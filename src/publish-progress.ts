import { randomUUID } from 'crypto';
import { db } from './db.js';
import { requireBackendApp, requireEnvConfirmed } from './backend-service.js';
import { config } from './config.js';
import { parseRuntimeConfig, resourceNames } from './k8s-templates.js';

export type PublishMode = 'build' | 'manual';
export type StepStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';
export type PublishStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'warning';
export interface PublishProgress {
  runId: string;
  mode: PublishMode;
  configRevision: number;
  deploymentId: number | null;
  reusedDeployment: boolean;
  status: PublishStatus;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  steps: Array<{ id: string; status: StepStatus; startedAt: string | null; finishedAt: string | null; log?: string | null }>;
  result: Record<string, unknown>;
  error: { stage: string; code: string; message: string } | null;
  buildLog: string | null;
}

const buildSteps = ['clone', 'commit', 'registry', 'build', 'push', 'digest'];
const deploySteps = ['enqueue', 'stop', 'secret', 'service', 'volume', 'workload', 'ready', 'route'];

export function parsePublishProgress(raw: string | null | undefined): PublishProgress | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as PublishProgress)
      : null;
  } catch {
    // Corrupt JSON in the DB should never abort the restart-recovery loop.
    return null;
  }
}

export function getPublishProgress(appId: number): PublishProgress | null {
  const row = db.prepare('SELECT publish_progress FROM apps WHERE id = ?').get(appId) as
    { publish_progress: string | null } | undefined;
  return parsePublishProgress(row?.publish_progress);
}

export function publishSummary(raw: string | null | undefined) {
  const progress = parsePublishProgress(raw);
  return progress ? {
    runId: progress.runId,
    status: progress.status,
    currentStep: progress.steps.find(step => step.status === 'running')?.id ?? null,
    updatedAt: progress.updatedAt,
  } : null;
}

export function isPublishing(appId: number): boolean {
  const status = getPublishProgress(appId)?.status;
  return status === 'queued' || status === 'running';
}

export function beginPublish(appId: number, mode: PublishMode): PublishProgress {
  const row = requireBackendApp(appId);
  requireEnvConfirmed(row);
  const now = new Date().toISOString();
  const names = resourceNames(appId, row.slug);
  const progress: PublishProgress = {
    runId: randomUUID(), mode, configRevision: row.project_config_revision ?? 0,
    deploymentId: null, reusedDeployment: false, status: 'queued',
    createdAt: now, updatedAt: now, finishedAt: null, error: null, buildLog: null,
    steps: ['queued', ...(mode === 'build' ? buildSteps : []), ...deploySteps].map(id => ({
      id, status: id === 'queued' ? 'running' : 'pending',
      startedAt: id === 'queued' ? now : null, finishedAt: null,
    })),
    result: {
      namespace: config.backend.kubernetes.namespace,
      deploymentName: names.deployment, serviceName: names.service,
    },
  };
  db.prepare('UPDATE apps SET publish_progress = ? WHERE id = ?').run(JSON.stringify(progress), appId);
  return progress;
}

export function updatePublish(appId: number, runId: string, update: (progress: PublishProgress) => void): void {
  // Wrap the read-modify-write in a transaction so concurrent callers (e.g.
  // recordBuildLog + publishStep firing together) cannot interleave and clobber
  // each other. better-sqlite3 transactions are synchronous and atomic.
  db.transaction(() => {
    const progress = getPublishProgress(appId);
    if (!progress || progress.runId !== runId) return;
    update(progress);
    progress.updatedAt = new Date().toISOString();
    db.prepare('UPDATE apps SET publish_progress = ? WHERE id = ?').run(JSON.stringify(progress), appId);
  })();
}

export function publishStep(appId: number, runId: string, id: string, status: StepStatus): void {
  updatePublish(appId, runId, progress => {
    if (progress.status === 'failed' || progress.status === 'succeeded') return;
    const step = progress.steps.find(step => step.id === id);
    if (!step) return;
    const now = new Date().toISOString();
    step.status = status;
    if (status === 'running') {
      step.startedAt = now;
      step.finishedAt = null;
      progress.status = 'running';
    } else {
      step.finishedAt = now;
    }
  });
}

const BUILD_LOG_LIMIT = 32 * 1024;

export function recordBuildLog(appId: number, runId: string, log: string): void {
  const trimmed = typeof log === 'string' ? log.trim() : '';
  if (!trimmed) return;
  const capped = trimmed.length > BUILD_LOG_LIMIT ? trimmed.slice(-BUILD_LOG_LIMIT) : trimmed;
  updatePublish(appId, runId, progress => {
    progress.buildLog = capped;
  });
}

export function recordStepLog(appId: number, runId: string, stepId: string, log: string): void {
  const trimmed = typeof log === 'string' ? log.trim() : '';
  if (!trimmed) return;
  const capped = trimmed.length > BUILD_LOG_LIMIT ? trimmed.slice(-BUILD_LOG_LIMIT) : trimmed;
  updatePublish(appId, runId, progress => {
    const step = progress.steps.find(item => item.id === stepId);
    if (step) step.log = capped;
  });
}

export function failPublish(appId: number, runId: string, code = 'stage_failed'): void {
  updatePublish(appId, runId, progress => {
    // Guard against re-entry once a run has reached a terminal state. 'warning'
    // is also terminal (route sync partial success), so include it here to
    // avoid overwriting a finalized state on a later failPublish call.
    if (progress.status === 'succeeded' || progress.status === 'failed' || progress.status === 'warning') return;
    const step = progress.steps.find(step => step.status === 'running' || step.status === 'failed');
    const stage = step?.id ?? 'enqueue';
    const now = new Date().toISOString();
    if (step) { step.status = 'failed'; step.finishedAt = now; }
    for (const item of progress.steps) {
      if (item.status === 'pending') { item.status = 'skipped'; item.finishedAt = now; }
    }
    progress.status = stage === 'route' ? 'warning' : 'failed';
    progress.finishedAt = now;
    const messages: Record<string, string> = {
      clone: 'Could not fetch source code. Check the repository, branch and Git credentials.',
      commit: 'Could not determine the source commit.',
      registry: 'Registry authentication failed. Check the platform registry credentials.',
      build: 'Image build failed. Check the Dockerfile and build dependencies.',
      push: 'Image push failed. Check registry permissions and connectivity.',
      digest: 'Could not validate the pushed image digest.',
      enqueue: 'Could not schedule deployment. Check runtime configuration and available NodePorts.',
      stop: 'Could not stop the previous workload within the deployment deadline.',
      secret: 'Could not prepare environment configuration. Check Kubernetes permissions.',
      service: 'Could not configure the Service. Check Kubernetes permissions and NodePort availability.',
      workload: 'Could not apply the Deployment. Check Kubernetes permissions and resource limits.',
      ready: 'The new workload did not become ready. Check container logs, image access and the health check.',
      route: 'Container is ready, but domain routing could not be synchronized. NodePort access requires network connectivity.',
    };
    progress.error = {
      stage, code,
      message: code === 'platform_restarted' ? 'Platform restarted before this operation completed.' :
        messages[stage] ?? 'Publishing failed. Check the application configuration.',
    };
  });
}

export function attachPublishDeployment(appId: number, runId: string, deploymentId: number, reused = false): void {
  // Combine the attach + result refresh into a single transaction so a
  // concurrent updatePublish (e.g. publishStep) cannot interleave between the
  // two writes and get clobbered by refreshPublishResult's second write.
  db.transaction(() => {
    updatePublish(appId, runId, progress => {
      progress.deploymentId = deploymentId;
      progress.reusedDeployment = reused;
    });
    refreshPublishResult(appId, runId);
  })();
}

export function refreshPublishResult(appId: number, runId: string): void {
  const progress = getPublishProgress(appId);
  if (!progress || progress.runId !== runId || progress.deploymentId === null) return;
  const row = db.prepare(
    `SELECT d.*, a.slug FROM deployments d JOIN apps a ON a.id = d.app_id WHERE d.id = ? AND d.app_id = ?`,
  ).get(progress.deploymentId, appId) as {
    deployment_number: number; config_snapshot: string; node_port: number | null;
    image_ref: string; image_digest: string; git_commit: string | null; slug: string;
  } | undefined;
  if (!row) return;
  const runtime = parseRuntimeConfig(row.config_snapshot);
  updatePublish(appId, runId, next => {
    Object.assign(next.result, {
      deploymentNumber: row.deployment_number, imageRef: row.image_ref, imageDigest: row.image_digest,
      gitCommit: next.result.gitCommit ?? row.git_commit, deployedGitCommit: row.git_commit,
      containerPort: runtime?.port, healthPath: runtime?.healthPath, tier: runtime?.tier,
      nodePort: row.node_port,
      nodeAddresses: row.node_port === null ? [] : config.backend.nodeIps.map(ip =>
        `${ip.includes(':') ? `[${ip}]` : ip}:${row.node_port}`),
      siteUrl: `https://${row.slug}.${config.domains.site}`,
    });
  });
}

export function confirmPublishRoutes(routes: Array<{ appId: number; nodePort: number; status: string; runId?: string }>): void {
  for (const route of routes) {
    const progress = getPublishProgress(route.appId);
    if (!progress || progress.runId !== route.runId || !['running', 'warning'].includes(progress.status) || progress.deploymentId === null) continue;
    const step = progress.steps.find(step => step.id === 'route');
    if (!step || !['running', 'failed'].includes(step.status)) continue;
    const app = db.prepare('SELECT active_deployment_id, node_port, backend_status FROM apps WHERE id = ?')
      .get(route.appId) as { active_deployment_id: number; node_port: number | null; backend_status: string };
    if (app.active_deployment_id !== progress.deploymentId || app.node_port !== route.nodePort ||
        app.backend_status !== 'running' || route.status !== 'running') continue;
    updatePublish(route.appId, progress.runId, next => {
      const now = new Date().toISOString();
      const routeStep = next.steps.find(item => item.id === 'route')!;
      routeStep.status = 'succeeded'; routeStep.finishedAt = now;
      next.status = 'succeeded'; next.finishedAt = now; next.error = null;
    });
  }
}

export function interruptUnsubmittedPublishes(): void {
  const rows = db.prepare("SELECT id FROM apps WHERE kind = 'backend' AND publish_progress IS NOT NULL")
    .all() as Array<{ id: number }>;
  for (const { id } of rows) {
    // Defensive: parsePublishProgress now returns null on corrupt JSON, and a
    // concurrent clear between the SELECT and the read is handled gracefully
    // rather than throwing and aborting the whole recovery loop.
    const progress = getPublishProgress(id);
    if (!progress) continue;
    if (['queued', 'running'].includes(progress.status) && progress.deploymentId === null) {
      failPublish(id, progress.runId, 'platform_restarted');
    }
  }
}
