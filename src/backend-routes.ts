import { Router, Request, Response } from 'express';
import type { IncomingMessage } from 'http';
import { db } from './db.js';
import { requireAuth } from './auth.js';
import { config } from './config.js';
import { K8sApiError, getK8sApi, type K8sPod } from './k8s-client.js';
import { KubeConnectionError } from './k8s-connection.js';
import { KubeconfigError } from './kubeconfig.js';
import { buildState, triggerBuild } from './ci-service.js';
import { readProjectConfig, saveProjectConfig, validateGitConnection } from './project-config.js';
import { appSelector, parseRuntimeConfig, parseVolumeConfig, resourceNames } from './k8s-templates.js';
import { getPublishProgress, isPublishing, parsePublishProgress } from './publish-progress.js';
import { toIsoUtc } from './time.js';
import {
  BackendError,
  backendEnvSecretName,
  type AppRow,
  type DeploymentRow,
  describeError,
  ensureBackendEnabled,
  getAppBySlug,
  getBackendEnvKeys,
  isAppBusy,
  requestDeploy,
  requestRestart,
  requestStart,
  requestStop,
} from './backend-service.js';

const router = Router();

export function siteUrl(slug: string): string {
  return `https://${slug}.${config.domains.site}`;
}

export function serializeDeployment(row: DeploymentRow) {
  return {
    id: row.id,
    appId: row.app_id,
    deploymentNumber: row.deployment_number,
    imageRef: row.image_ref,
    imageDigest: row.image_digest,
    status: row.status,
    nodePort: row.node_port,
    failureReason: row.failure_reason,
    runtime: parseRuntimeConfig(row.config_snapshot),
    createdBy: row.created_by,
    gitCommit: row.git_commit ?? null,
    buildUrl: row.build_url ?? null,
    createdAt: toIsoUtc(row.created_at),
    startedAt: toIsoUtc(row.started_at),
    finishedAt: toIsoUtc(row.finished_at),
  };
}

export function serializeBackendApp(app: AppRow) {
  return {
    id: app.id,
    appIdentity: app.app_identity,
    userId: app.user_id,
    slug: app.slug,
    title: app.title,
    kind: app.kind,
    desiredState: app.desired_state,
    backendStatus: app.backend_status,
    activeDeploymentId: app.active_deployment_id,
    nodePort: app.node_port,
    runtimeConfig: parseRuntimeConfig(app.runtime_config),
    siteUrl: siteUrl(app.slug),
    ciStatus: app.ci_status ?? 'idle',
    ciBuildUrl: app.ci_build_url ?? null,
    ciError: app.ci_error ?? null,
    gitConfigured: Boolean(app.git_url),
    createdAt: toIsoUtc(app.created_at),
  };
}

function loadOwnedApp(req: Request, res: Response): AppRow | null {
  const app = getAppBySlug(req.params.slug);
  if (!app || app.kind !== 'backend') {
    res.status(404).json({ error: 'App not found' });
    return null;
  }
  if (app.user_id !== req.user!.userId) {
    res.status(403).json({ error: 'Forbidden' });
    return null;
  }
  return app;
}

function guard(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response): void => {
    handler(req, res).catch(error => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof BackendError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      if (error instanceof KubeConnectionError || error instanceof KubeconfigError) {
        console.error('Backend route error:', error.message);
        res.status(503).json({ error: error.message });
        return;
      }
      if (error instanceof K8sApiError) {
        console.error('Backend route error:', error.message);
        res.status(502).json({ error: 'Kubernetes API request failed' });
        return;
      }
      console.error('Backend route error:', error);
      res.status(500).json({ error: 'Internal server error' });
    });
  };
}

function latestDeployment(appId: number): DeploymentRow | null {
  return (
    (db
      .prepare(
        'SELECT * FROM deployments WHERE app_id = ? ORDER BY deployment_number DESC LIMIT 1',
      )
      .get(appId) as DeploymentRow | undefined) ?? null
  );
}

function isReady(pod: K8sPod): boolean {
  const statuses = pod.status?.containerStatuses;
  return Boolean(statuses?.length) && statuses!.every(status => status.ready);
}

// GET /api/apps/:slug/status - lightweight status for polling
router.get(
  '/:slug/status',
  requireAuth,
  guard(async (req, res) => {
    const app = loadOwnedApp(req, res);
    if (!app) return;

    const deployment = latestDeployment(app.id);
    res.set('Cache-Control', 'no-store');
    res.status(200).json({
      status: {
        slug: app.slug,
        kind: app.kind,
        desiredState: app.desired_state,
        backendStatus: app.backend_status,
        activeDeploymentId: app.active_deployment_id,
        nodePort: app.node_port,
        siteUrl: siteUrl(app.slug),
        ciStatus: app.ci_status ?? 'idle',
        ciBuildUrl: app.ci_build_url ?? null,
        ciError: app.ci_error ?? null,
        publishProgress: parsePublishProgress(app.publish_progress),
        deployment: deployment ? serializeDeployment(deployment) : null,
      },
    });
  }),
);

router.get(
  '/:slug/publish-preview',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;
    const mode = req.query.mode ?? 'build';
    if (mode !== 'build' && mode !== 'manual') throw new BackendError(400, 'Invalid publish mode');
    const runtime = parseRuntimeConfig(app.runtime_config);
    if (!runtime) throw new BackendError(409, 'App runtime configuration is invalid');
    const build = buildState(app);
    const blockers: string[] = [];
    if (isAppBusy(app.id) || isPublishing(app.id)) blockers.push('Another operation is in progress for this app.');
    if (mode === 'build' && !build.enabled) blockers.push('Image registry build credentials are not configured.');
    if (mode === 'build' && !app.git_url) blockers.push('Complete the project configuration before publishing.');
    if (config.backend.nodeIps.length === 0) blockers.push('No Kubernetes node IPs are configured.');
    const envNeedsConfirmation = app.env_confirmed !== 1;
    let envKeys: string[] = [];
    if (envNeedsConfirmation) {
      blockers.push('Confirm environment configuration before publishing.');
    } else {
      try {
        envKeys = await getBackendEnvKeys(app.id);
      } catch {
        blockers.push('Could not read environment variable names. Check Kubernetes connectivity and permissions.');
      }
    }
    const latest = getAppBySlug(app.slug);
    if (!latest || latest.project_config_revision !== app.project_config_revision) {
      throw new BackendError(409, 'Project configuration changed. Review the publish confirmation again.');
    }
    let gitUrl = mode === 'build' ? build.gitUrl : '';
    if (/^[a-z]+:\/\//i.test(gitUrl)) {
      try {
        const url = new URL(gitUrl);
        url.username = ''; url.password = ''; url.search = ''; url.hash = '';
        gitUrl = url.toString();
      } catch {
        gitUrl = '[invalid repository URL]';
      }
    } else {
      gitUrl = gitUrl.replace(/^[^@]+@/, '').split(/[?#]/)[0];
    }
    const names = resourceNames(app.id, app.slug);
    const tier = config.backend.tiers[runtime.tier];
    res.set('Cache-Control', 'no-store');
    res.json({ preview: {
      app: { id: app.id, appIdentity: app.app_identity, slug: app.slug, title: app.title,
        hasPersistentStorage: parseVolumeConfig(app.volume_config)?.enabled === true }, mode,
      configRevision: app.project_config_revision ?? 0,
      source: { gitUrl, gitBranch: mode === 'build' ? build.gitBranch : '', dockerfilePath: mode === 'build' ? build.dockerfilePath : '' },
      runtime: { ...runtime, cpu: tier.cpu, memory: tier.memory },
      envKeys, envNeedsConfirmation, envSecretName: backendEnvSecretName(app), imageRepo: build.imageRepo,
      target: { namespace: config.backend.kubernetes.namespace, deploymentName: names.deployment,
        serviceName: names.service, currentNodePort: app.node_port },
      canPublish: blockers.length === 0, blockers,
    } });
  }),
);

// GET /api/apps/:slug/project-config - project build and runtime configuration
router.get(
  '/:slug/project-config',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;
    res.set('Cache-Control', 'no-store');
    res.status(200).json(await readProjectConfig(app, { includeGitPassword: true }));
  }),
);

// PATCH /api/apps/:slug/project-config - save Git settings, port and env vars
router.patch(
  '/:slug/project-config',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;
    res.status(200).json(await saveProjectConfig(app, req.body ?? {}));
  }),
);

// POST /api/apps/:slug/git/validate - validate repository access with the supplied credentials
router.post(
  '/:slug/git/validate',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;
    const result = await validateGitConnection(app, req.body ?? {});
    res.status(200).json({ ok: true, branches: result.branches });
  }),
);

// GET /api/apps/:slug/build - CI build configuration and derived image repo
router.get(
  '/:slug/build',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;
    res.status(200).json({ build: buildState(app) });
  }),
);

// POST /api/apps/:slug/builds - build on this server, push to the registry and deploy
router.post(
  '/:slug/builds',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;
    const result = triggerBuild(app, req.body?.expectedConfigRevision);
    res.status(202).json({
      status: result.status,
      runId: result.runId,
      build: { imageRepo: result.imageRepo },
    });
  }),
);

// GET /api/apps/:slug/deployments - deployment history
router.get(
  '/:slug/deployments',
  requireAuth,
  guard(async (req, res) => {
    const app = loadOwnedApp(req, res);
    if (!app) return;

    const deployments = db
      .prepare('SELECT * FROM deployments WHERE app_id = ? ORDER BY deployment_number DESC')
      .all(app.id) as DeploymentRow[];

    res.status(200).json({ deployments: deployments.map(serializeDeployment) });
  }),
);

// POST /api/apps/:slug/deployments - deploy an image digest
router.post(
  '/:slug/deployments',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;

    const { image } = req.body ?? {};
    if (typeof image !== 'string' || !image) {
      res.status(400).json({ error: 'Image reference is required' });
      return;
    }

    const result = requestDeploy(app.id, {
      image,
      createdBy: req.user!.userId,
      expectedConfigRevision: req.body?.expectedConfigRevision,
    });

    res.status(202).json({
      runId: getPublishProgress(app.id)?.runId,
      deployment: serializeDeployment(
        db.prepare('SELECT * FROM deployments WHERE id = ?').get(result.deploymentId) as DeploymentRow,
      ),
    });
  }),
);

// GET /api/apps/:slug/deployments/:number/logs - current/previous container logs
router.get(
  '/:slug/deployments/:number/logs',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;

    const deploymentNumber = Number(req.params.number);
    if (!Number.isInteger(deploymentNumber) || deploymentNumber <= 0) {
      res.status(404).json({ error: 'Deployment not found' });
      return;
    }
    const deployment = db
      .prepare('SELECT id FROM deployments WHERE app_id = ? AND deployment_number = ?')
      .get(app.id, deploymentNumber);
    if (!deployment) {
      res.status(404).json({ error: 'Deployment not found' });
      return;
    }

    const pods = await getK8sApi().listPods(appSelector(app.id));
    if (pods.length === 0) {
      res.status(404).json({ error: 'No pod is available for this deployment' });
      return;
    }
    const pod = pods.find(isReady) ?? pods[0];

    const parsedTail = parseInt(String(req.query.tail ?? '500'), 10);
    const tail = Number.isFinite(parsedTail)
      ? Math.min(Math.max(parsedTail, 1), 500)
      : 500;
    const follow = req.query.follow === '1' || req.query.follow === 'true';

    let stream: IncomingMessage;
    try {
      stream = await getK8sApi().podLogStream(pod.metadata.name, tail, follow);
    } catch (error) {
      res.status(502).json({ error: `Could not read pod logs: ${describeError(error)}` });
      return;
    }

    if (!follow) {
      res.type('text/plain; charset=utf-8');
      // Clean up the upstream stream if the client disconnects mid-stream,
      // otherwise res.write keeps piping to a dead response.
      req.on('close', () => stream.destroy());
      stream.on('data', chunk => res.write(chunk));
      stream.on('end', () => res.end());
      stream.on('error', () => res.end());
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 5000\n\n');

    let buffer = '';
    stream.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        res.write(`data: ${JSON.stringify(line)}\n\n`);
      }
    });
    // Guard against double-finish: Node streams can emit 'error' after 'end'
    // in edge cases, and calling res.end() twice on an already-finished
    // response emits write errors.
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (buffer) res.write(`data: ${JSON.stringify(buffer)}\n\n`);
      res.end();
    };
    stream.on('end', finish);
    stream.on('error', finish);
    req.on('close', () => stream.destroy());
  }),
);

// GET /api/apps/:slug/deployments/:number/publish-progress - deployment process log
router.get(
  '/:slug/deployments/:number/publish-progress',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;

    const deploymentNumber = Number(req.params.number);
    if (!Number.isInteger(deploymentNumber) || deploymentNumber <= 0) {
      res.status(404).json({ error: 'Deployment not found' });
      return;
    }
    const deployment = db
      .prepare('SELECT id FROM deployments WHERE app_id = ? AND deployment_number = ?')
      .get(app.id, deploymentNumber) as { id: number } | undefined;
    if (!deployment) {
      res.status(404).json({ error: 'Deployment not found' });
      return;
    }

    const progress = parsePublishProgress(app.publish_progress);
    res.set('Cache-Control', 'no-store');
    if (!progress || progress.deploymentId !== deployment.id) {
      res.status(200).json({ progress: null });
      return;
    }
    res.status(200).json({ progress });
  }),
);

// GET /api/apps/:slug/env - environment variable names only
router.get(
  '/:slug/env',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;

    const keys = await getBackendEnvKeys(app.id);
    res.status(200).json({ keys });
  }),
);

router.post(
  '/:slug/stop',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;

    requestStop(app.id);
    res.status(202).json({ message: 'Stop requested' });
  }),
);

router.post(
  '/:slug/start',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;

    requestStart(app.id);
    res.status(202).json({ message: 'Start requested' });
  }),
);

router.post(
  '/:slug/restart',
  requireAuth,
  guard(async (req, res) => {
    ensureBackendEnabled();
    const app = loadOwnedApp(req, res);
    if (!app) return;

    requestRestart(app.id);
    res.status(202).json({ message: 'Restart requested' });
  }),
);

export { router as backendRouter };
