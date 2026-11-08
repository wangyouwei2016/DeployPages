import { db } from './db.js';
import { config } from './config.js';
import { parseImageRef } from './backend-image.js';
import {
  BackendError,
  ensureBackendEnabled,
  isAppBusy,
  requestDeploy,
  type AppRow,
  type DeploymentRow,
} from './backend-service.js';
import { getBuildRunner, type BuildRequest } from './build-runner.js';
import { decryptPassword } from './credential-crypto.js';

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

  try {
    const imageRepo = buildImageRepo(app.slug);
    if (!imageRepo) {
      throw new BackendError(503, 'No image registry prefix is configured');
    }
    const build = readBuildConfig(app);
    if (!build.gitUrl) {
      throw new BackendError(409, 'Complete the project configuration before building');
    }

    const request: BuildRequest = {
      appId: app.id,
      gitUrl: build.gitUrl,
      gitBranch: build.gitBranch,
      dockerfilePath: build.dockerfilePath,
      imageRepo,
      gitCredentials: gitCredentialsOf(app),
    };
    const result = await getBuildRunner().build(request);

    const parsed = parseImageRef(result.imageRef, config.backend.registryPrefixes);
    if (!parsed.ok || parsed.digest !== result.digest) {
      throw new BackendError(502, 'Build produced an image outside the approved registry');
    }

    setBuildStatus(app.id, 'success', null);

    const existing = findReadyDeploymentByDigest(app.id, result.digest);
    if (existing) {
      db.prepare('UPDATE deployments SET git_commit = COALESCE(git_commit, ?) WHERE id = ?').run(
        result.commit,
        existing.id,
      );
      return;
    }

    requestDeploy(app.id, {
      image: result.imageRef,
      createdBy: app.user_id,
      gitCommit: result.commit,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Build failed for ${app.slug}:`, message);
    setBuildStatus(app.id, 'failed', message.slice(0, 500));
  }
}

export function triggerBuild(app: AppRow): { status: 'queued'; imageRepo: string } {
  ensureBackendEnabled();
  if (!isCiEnabled()) {
    throw new BackendError(503, 'Image registry build credentials are not configured');
  }
  if (app.ci_status === 'queued' || app.ci_status === 'building' || activeApps.has(app.id)) {
    throw new BackendError(409, 'A build is already in progress for this app');
  }
  if (isAppBusy(app.id)) {
    throw new BackendError(409, 'Another operation is in progress for this app');
  }
  if (!app.git_url) {
    throw new BackendError(409, 'Complete the project configuration before building');
  }

  const imageRepo = buildImageRepo(app.slug);
  if (!imageRepo) {
    throw new BackendError(503, 'No image registry prefix is configured');
  }

  setBuildStatus(app.id, 'queued', null);
  activeApps.add(app.id);
  pending.push({ appId: app.id });
  drain();
  return { status: 'queued', imageRepo };
}

export function resetStaleBuilds(): void {
  db.prepare(
    `UPDATE apps
     SET ci_status = 'failed', ci_error = 'Platform restarted during build', ci_updated_at = datetime('now')
     WHERE kind = 'backend' AND ci_status IN ('queued', 'building')`,
  ).run();
}
