import { db } from './db.js';
import { config } from './config.js';
import { parseImageRef } from './backend-image.js';
import {
  BackendError,
  backendEnvSecretName,
  requireBackendApp,
  requireEnvConfirmed,
  ensureBackendEnabled,
  isAppBusy,
  requestDeploy,
  checkConfigRevision,
  inspectApp,
  finishPublishRouting,
  type AppRow,
  type DeploymentRow,
} from './backend-service.js';
import { getBuildRunner, BuildError, type BuildRequest, type BuildOutputCallback } from './build-runner.js';
import { decryptPassword } from './credential-crypto.js';
import { getK8sApi } from './k8s-client.js';
import { parseRuntimeConfig, resourceNames } from './k8s-templates.js';
import {
  attachPublishDeployment, beginPublish, failPublish, getPublishProgress, interruptUnsubmittedPublishes,
  isPublishing, publishStep, recordBuildLog, recordStepLog, updatePublish,
} from './publish-progress.js';

export interface BuildConfig {
  gitUrl: string;
  gitBranch: string;
  dockerfilePath: string;
}

export interface BuildState extends BuildConfig {
  enabled: boolean;
  imageRepo: string | null;
}

const GIT_URL_RE = /^(https?:\/\/|ssh:\/\/|git@)[^\s]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const RELATIVE_PATH_RE = /^[A-Za-z0-9._/-]+$/;
const MAX_FIELD_LENGTH = 500;

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new BackendError(400, `${field} is required`);
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_FIELD_LENGTH) {
    throw new BackendError(400, `${field} is too long`);
  }
  return trimmed;
}

export function imageRepoPrefix(): string | null {
  const prefix = (config.backend.registryPrefixes[0] || '').replace(/\/+$/, '');
  return prefix || null;
}

export function buildImageRepo(slug: string): string | null {
  const prefix = imageRepoPrefix();
  return prefix ? `${prefix}/${slug}` : null;
}

export function isCiEnabled(): boolean {
  return Boolean(
    imageRepoPrefix() &&
      config.backend.build.registryUsername &&
      config.backend.build.registryPassword,
  );
}

export function readBuildConfig(app: AppRow): BuildConfig {
  return {
    gitUrl: app.git_url || '',
    gitBranch: app.git_branch || 'main',
    dockerfilePath: app.dockerfile_path || 'Dockerfile',
  };
}

export function buildState(app: AppRow): BuildState {
  return {
    ...readBuildConfig(app),
    enabled: isCiEnabled(),
    imageRepo: buildImageRepo(app.slug),
  };
}

export function validateBuildConfig(input: unknown): BuildConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BackendError(400, 'Build configuration is required');
  }
  const raw = input as Record<string, unknown>;

  const gitUrl = requiredString(raw.gitUrl, 'Git URL');
  if (!GIT_URL_RE.test(gitUrl)) {
    throw new BackendError(400, 'Git URL must start with http://, https://, ssh:// or git@');
  }

  const gitBranch =
    raw.gitBranch === undefined || raw.gitBranch === null || raw.gitBranch === ''
      ? 'main'
      : requiredString(raw.gitBranch, 'Git branch');
  if (!BRANCH_RE.test(gitBranch)) {
    throw new BackendError(400, 'Git branch contains invalid characters');
  }

  const dockerfilePath =
    raw.dockerfilePath === undefined || raw.dockerfilePath === null || raw.dockerfilePath === ''
      ? 'Dockerfile'
      : requiredString(raw.dockerfilePath, 'Dockerfile path');
  const segments = dockerfilePath.split('/');
  if (
    !RELATIVE_PATH_RE.test(dockerfilePath) ||
    dockerfilePath.startsWith('/') ||
    dockerfilePath.includes('\\') ||
    segments.some(segment => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new BackendError(400, 'Dockerfile path must be a relative path inside the repository');
  }

  return { gitUrl, gitBranch, dockerfilePath };
}

type CiStatus = 'queued' | 'building' | 'success' | 'failed';

function setBuildStatus(appId: number, status: CiStatus, error: string | null): void {
  db.prepare(
    `UPDATE apps
     SET ci_status = ?, ci_error = ?, ci_updated_at = datetime('now')
     WHERE id = ?`,
  ).run(status, error, appId);
}

interface BuildJob {
  appId: number;
  runId: string;
}

const pending: BuildJob[] = [];
const activeApps = new Set<number>();
let running = 0;
let idleWaiters: Array<() => void> = [];

function notifyIdle(): void {
  if (running > 0 || pending.length > 0) return;
  const waiters = idleWaiters;
  idleWaiters = [];
  for (const resolve of waiters) resolve();
}

export function waitForBuildQueue(): Promise<void> {
  if (running === 0 && pending.length === 0) return Promise.resolve();
  return new Promise(resolve => idleWaiters.push(resolve));
}

function drain(): void {
  while (running < config.backend.build.concurrency && pending.length > 0) {
    const job = pending.shift()!;
    running += 1;
    void runBuild(job)
      .catch(error => {
        console.error('Build job error:', error);
      })
      .finally(() => {
        running -= 1;
        activeApps.delete(job.appId);
        notifyIdle();
        drain();
      });
  }
  notifyIdle();
}

function gitCredentialsOf(app: AppRow): { username: string; password: string } | null {
  if (!app.git_secret) return null;
  if (!app.git_username) {
    throw new BackendError(409, 'Saved Git credential is incomplete; re-enter username and password');
  }
  return { username: app.git_username, password: decryptPassword(app.git_secret) };
}

function findReadyDeploymentByDigest(appId: number, digest: string): DeploymentRow | null {
  return (
    (db
      .prepare(
        `SELECT d.* FROM deployments d
         JOIN apps a ON a.active_deployment_id = d.id
         WHERE a.id = ? AND d.image_digest = ? AND d.status = 'ready'`,
      )
      .get(appId, digest) as DeploymentRow | undefined) ?? null
  );
}

async function runBuild(job: BuildJob): Promise<void> {
  const app = db.prepare('SELECT * FROM apps WHERE id = ?').get(job.appId) as AppRow | undefined;
  if (!app || app.kind !== 'backend') return;

  setBuildStatus(app.id, 'building', null);
  publishStep(app.id, job.runId, 'queued', 'succeeded');
  let built = false;

  // Stream build output into the build step's log in publish_progress.
  // Throttle DB writes so a long docker build does not hammer SQLite.
  const buildLogLines: string[] = [];
  let lastFlush = 0;
  const flushBuildLog = (force = false) => {
    const now = Date.now();
    if (!force && now - lastFlush < 500) return;
    lastFlush = now;
    if (buildLogLines.length === 0) return;
    recordStepLog(app.id, job.runId, 'build', buildLogLines.join('\n'));
    // Clear the buffer so each flush only emits new lines. Without this the
    // array grows unboundedly and every flush re-emits all previous lines.
    buildLogLines.length = 0;
  };

  try {
    requireEnvConfirmed(app);
    const imageRepo = buildImageRepo(app.slug);
    if (!imageRepo) {
      throw new BackendError(503, 'No image registry prefix is configured');
    }
    const build = readBuildConfig(app);
    if (!build.gitUrl) {
      throw new BackendError(409, 'Complete the project configuration before building');
    }

    publishStep(app.id, job.runId, 'clone', 'running');
    const request: BuildRequest = {
      appId: app.id,
      gitUrl: build.gitUrl,
      gitBranch: build.gitBranch,
      dockerfilePath: build.dockerfilePath,
      imageRepo,
      gitCredentials: gitCredentialsOf(app),
    };
    const onOutput: BuildOutputCallback = (_step, line) => {
      buildLogLines.push(line);
      flushBuildLog();
    };
    const result = await getBuildRunner().build(request, (step, status) => {
      publishStep(app.id, job.runId, step, status);
    }, onOutput);
    flushBuildLog(true);

    publishStep(app.id, job.runId, 'digest', 'running');
    const parsed = parseImageRef(result.imageRef, config.backend.registryPrefixes);
    if (!parsed.ok || parsed.digest !== result.digest) {
      throw new BackendError(502, 'Build produced an image outside the approved registry');
    }

    publishStep(app.id, job.runId, 'digest', 'succeeded');
    built = true;
    setBuildStatus(app.id, 'success', null);
    recordBuildLog(app.id, job.runId, result.log);
    recordStepLog(app.id, job.runId, 'build', result.log);
    updatePublish(app.id, job.runId, progress => {
      Object.assign(progress.result, { gitCommit: result.commit, imageRef: result.imageRef, imageDigest: result.digest });
    });
    publishStep(app.id, job.runId, 'enqueue', 'running');

    const existing = findReadyDeploymentByDigest(app.id, result.digest);
    let snapshot: { envSecretName?: string; projectConfigRevision?: number; port?: number } | null = null;
    if (existing) {
      try {
        const parsed = JSON.parse(existing.config_snapshot);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          snapshot = parsed as { envSecretName?: string; projectConfigRevision?: number; port?: number };
        }
      } catch {
        // Malformed config_snapshot: fall through to a normal deploy instead of
        // failing the build with a confusing JSON parse error.
        snapshot = null;
      }
    }
    if (existing && existing.image_ref === result.imageRef && app.desired_state === 'running' &&
        snapshot?.envSecretName === backendEnvSecretName(app) &&
        snapshot?.projectConfigRevision === (app.project_config_revision ?? 0) &&
        JSON.stringify(parseRuntimeConfig(snapshot)) === JSON.stringify(parseRuntimeConfig(app.runtime_config))) {
      const [state, service] = await Promise.all([
        inspectApp(app.id, app.slug, existing.id), getK8sApi().getService(resourceNames(app.id, app.slug).service),
      ]);
      if (state.ready && service?.spec?.ports?.some(port =>
        port.nodePort === existing.node_port && port.port === snapshot.port)) {
        attachPublishDeployment(app.id, job.runId, existing.id, true);
        for (const step of ['enqueue', 'stop', 'secret', 'service', 'volume', 'workload']) {
          publishStep(app.id, job.runId, step, 'skipped');
        }
        publishStep(app.id, job.runId, 'ready', 'succeeded');
        await finishPublishRouting(app.id, job.runId);
        return;
      }
    }

    requestDeploy(app.id, {
      image: result.imageRef,
      createdBy: app.user_id,
      gitCommit: result.commit,
      runId: job.runId,
      expectedConfigRevision: getPublishProgress(app.id)?.configRevision,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Build failed for ${app.slug}:`, message);
    flushBuildLog(true);
    if (error instanceof BuildError && error.log) {
      recordBuildLog(app.id, job.runId, error.log);
      recordStepLog(app.id, job.runId, 'build', error.log);
    }
    if (!built) setBuildStatus(app.id, 'failed', 'Image build failed. Check the publish progress for the failing stage.');
    failPublish(app.id, job.runId);
  }
}

export function triggerBuild(app: AppRow, expectedConfigRevision?: unknown): { status: 'queued'; imageRepo: string; runId: string } {
  ensureBackendEnabled();
  app = requireBackendApp(app.id);
  requireEnvConfirmed(app);
  checkConfigRevision(app, expectedConfigRevision);
  if (!isCiEnabled()) {
    throw new BackendError(503, 'Image registry build credentials are not configured');
  }
  if (app.ci_status === 'queued' || app.ci_status === 'building' || activeApps.has(app.id)) {
    throw new BackendError(409, 'A build is already in progress for this app');
  }
  if (isAppBusy(app.id) || isPublishing(app.id)) {
    throw new BackendError(409, 'Another operation is in progress for this app');
  }
  if (!app.git_url) {
    throw new BackendError(409, 'Complete the project configuration before building');
  }

  const imageRepo = buildImageRepo(app.slug);
  if (!imageRepo) {
    throw new BackendError(503, 'No image registry prefix is configured');
  }

  const progress = beginPublish(app.id, 'build');
  setBuildStatus(app.id, 'queued', null);
  activeApps.add(app.id);
  pending.push({ appId: app.id, runId: progress.runId });
  drain();
  return { status: 'queued', imageRepo, runId: progress.runId };
}

export function resetStaleBuilds(): void {
  interruptUnsubmittedPublishes();
  db.prepare(
    `UPDATE apps
     SET ci_status = 'failed', ci_error = 'Platform restarted during build', ci_updated_at = datetime('now')
     WHERE kind = 'backend' AND ci_status IN ('queued', 'building')`,
  ).run();
}
