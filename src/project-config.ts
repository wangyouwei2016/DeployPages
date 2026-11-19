import { config, type BackendTier } from './config.js';
import { db } from './db.js';
import {
  BackendError,
  getBackendEnv,
  backendEnvSecretName,
  readBackendSecret,
  writeBackendEnv,
  withAppConfigurationLock,
  validateEnvInput,
  validatePort,
  type AppRow,
} from './backend-service.js';
import { buildImageRepo, isCiEnabled, validateBuildConfig } from './ci-service.js';
import { decryptPassword, encryptPassword } from './credential-crypto.js';
import { getGitValidator } from './git-validate.js';
import {
  parseRuntimeConfig,
  parseVolumeConfig,
  type BackendRuntimeConfig,
  type VolumeConfig,
} from './k8s-templates.js';

// Re-export so callers that import from project-config still get the type/parser.
export { parseVolumeConfig, type VolumeConfig } from './k8s-templates.js';

export interface ProjectConfig {
  gitUrl: string;
  gitBranch: string;
  dockerfilePath: string;
  gitUsername: string;
  gitPassword: string;
  port: number;
  healthPath: string;
  tier: BackendTier;
  env: Record<string, string>;
  envSecretName: string;
  envNeedsConfirmation: boolean;
  volume: VolumeConfig | null;
}

export interface ProjectConfigView {
  config: ProjectConfig;
  build: {
    enabled: boolean;
    imageRepo: string | null;
  };
}

function runtimeOf(app: AppRow): BackendRuntimeConfig {
  const runtime = parseRuntimeConfig(app.runtime_config);
  if (!runtime) {
    throw new BackendError(409, 'App runtime configuration is invalid');
  }
  return runtime;
}

// Mount paths the platform never lets users write to, to avoid clobbering
// system directories or the existing /tmp emptyDir.
const FORBIDDEN_MOUNT_PATHS = new Set([
  '/', '/tmp', '/proc', '/sys', '/dev', '/etc', '/var', '/usr',
  '/bin', '/sbin', '/lib', '/boot', '/run',
]);

/**
 * Validate user-supplied volume configuration from the project config form.
 * When storage is disabled on the platform, any volume input is rejected.
 */
function validateVolumeInput(raw: unknown): VolumeConfig | null {
  if (!config.backend.storage.enabled) {
    if (raw === undefined || raw === null) return null;
    throw new BackendError(403, 'Persistent storage is not enabled on this platform');
  }
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BackendError(400, 'Volume configuration must be an object');
  }
  const v = raw as Record<string, unknown>;

  if (v.enabled !== true) return null;

  const sizeGi = Number(v.sizeGi ?? config.backend.storage.defaultSizeGi);
  if (!Number.isInteger(sizeGi) || sizeGi < 1 || sizeGi > config.backend.storage.maxSizeGi) {
    throw new BackendError(400, `Volume size must be an integer between 1 and ${config.backend.storage.maxSizeGi} Gi`);
  }

  const mountPath = typeof v.mountPath === 'string'
    ? v.mountPath.trim()
    : config.backend.storage.defaultMountPath;
  if (!mountPath.startsWith('/') || mountPath.length > 256 || /\s/.test(mountPath)) {
    throw new BackendError(400, 'Volume mount path must be an absolute path without spaces');
  }
  if (FORBIDDEN_MOUNT_PATHS.has(mountPath)) {
    throw new BackendError(400, 'Volume mount path is reserved or unsafe');
  }
  if (mountPath.split('/').includes('..')) {
    throw new BackendError(400, 'Volume mount path must not contain ..');
  }

  return { enabled: true, sizeGi, mountPath };
}

/**
 * Sum the provisioned storage (in Gi) across all backend apps owned by a user,
 * optionally excluding one app (the one being edited) so the new size can be
 * checked against the quota without a stale read.
 */
function userStorageUsageGi(userId: number, excludeAppId: number | null): number {
  const rows = db
    .prepare(`SELECT id, volume_config FROM apps WHERE user_id = ? AND kind = 'backend'`)
    .all(userId) as Array<{ id: number; volume_config: string | null }>;
  let total = 0;
  for (const row of rows) {
    if (row.id === excludeAppId) continue;
    const vol = parseVolumeConfig(row.volume_config);
    if (vol?.enabled) total += vol.sizeGi;
  }
  return total;
}

function assertStorageQuota(userId: number, excludeAppId: number, volume: VolumeConfig | null): void {
  if (!volume?.enabled) return;
  const usage = userStorageUsageGi(userId, excludeAppId);
  const limit = config.backend.quota.maxStorageGiPerUser;
  if (usage + volume.sizeGi > limit) {
    throw new BackendError(403, `Storage quota exceeded: using ${usage + volume.sizeGi} Gi of ${limit} Gi limit`);
  }
}

// Per-user mutex for storage quota checks. assertStorageQuota sums volume_config
// across ALL of a user's apps, but withAppConfigurationLock is per-app, so two
// concurrent saves on different apps for the same user could both pass the
// quota check. This lock serializes quota-sensitive saves per user.
const userStorageLocks = new Map<number, Promise<void>>();

async function withUserStorageLock<T>(userId: number, action: () => Promise<T>): Promise<T> {
  const prev = userStorageLocks.get(userId) ?? Promise.resolve();
  let result!: T;
  let error: unknown;
  let stored!: Promise<void>;
  // The guard runs the action after prev settles, and never rejects so a
  // failure cannot poison the chain for later callers. The stored promise is
  // the guard itself (a void, never-rejecting view) for cleanup comparison.
  const guard = prev.then(async () => {
    try {
      result = await action();
    } catch (e) {
      error = e;
    }
  });
  stored = guard.then(() => undefined, () => undefined);
  userStorageLocks.set(userId, stored);
  await stored;
  if (userStorageLocks.get(userId) === stored) {
    userStorageLocks.delete(userId);
  }
  if (error !== undefined) throw error;
  return result;
}

function optionalString(
  value: unknown,
  field: string,
  maxLength: number,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new BackendError(400, `${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new BackendError(400, `${field} is too long`);
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new BackendError(400, `${field} contains invalid characters`);
  }
  return trimmed;
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function validateCredentialPair(
  gitUrl: string,
  username: string,
  password: string | undefined,
  hasStoredPassword: boolean,
): void {
  if (password && !username) {
    throw new BackendError(400, 'Git username is required when a password is provided');
  }
  if ((password || (username && !hasStoredPassword)) && !isHttpUrl(gitUrl)) {
    throw new BackendError(400, 'Git username/password is only supported for http(s) URLs');
  }
  if (username && !password && !hasStoredPassword) {
    throw new BackendError(400, 'Git password is required for a new credential');
  }
}

export async function readProjectConfig(
  app: AppRow,
  options: { includeGitPassword?: boolean } = {},
): Promise<ProjectConfigView> {
  const runtime = runtimeOf(app);
  const envNeedsConfirmation = app.env_confirmed !== 1;
  const env = envNeedsConfirmation ? {} : await getBackendEnv(app.id);

  return {
    config: {
      gitUrl: app.git_url || '',
      gitBranch: app.git_branch || 'main',
      dockerfilePath: app.dockerfile_path || 'Dockerfile',
      gitUsername: app.git_username || '',
      gitPassword:
        options.includeGitPassword && app.git_secret ? decryptPassword(app.git_secret) : '',
      port: runtime.port,
      healthPath: runtime.healthPath,
      tier: runtime.tier,
      env,
      envSecretName: backendEnvSecretName(app),
      envNeedsConfirmation,
      volume: parseVolumeConfig(app.volume_config),
    },
    build: {
      enabled: isCiEnabled(),
      imageRepo: buildImageRepo(app.slug),
    },
  };
}

async function replaceEnv(app: AppRow, env: Record<string, string>): Promise<void> {
  const existing = await readBackendSecret(app);
  const removed = Object.keys(existing?.data ?? {}).filter(key => !(key in env));
  // Keep an independent Secret even for an explicitly empty configuration.
  await writeBackendEnv(app, env, removed);
}

export async function saveProjectConfig(app: AppRow, input: unknown): Promise<ProjectConfigView> {
  // Determine whether this save touches volume configuration, because the
  // storage-quota check sums volume across ALL of the user's apps and must be
  // serialized per user (not just per app) to avoid two concurrent saves on
  // different apps both passing the quota check.
  const touchesVolume = input && typeof input === 'object' && !Array.isArray(input)
    && (input as Record<string, unknown>).volume !== undefined;
  const run = () =>
    withAppConfigurationLock(app.id, () => {
      const latest = db.prepare('SELECT * FROM apps WHERE id = ?').get(app.id) as AppRow;
      return saveProjectConfigLocked(latest, input);
    });
  return touchesVolume ? withUserStorageLock(app.user_id, run) : run();
}

async function saveProjectConfigLocked(
  app: AppRow,
  input: unknown,
): Promise<ProjectConfigView> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BackendError(400, 'Project configuration is required');
  }
  const raw = input as Record<string, unknown>;
  if (app.env_confirmed !== 1 &&
      (raw.envConfirmation !== true || !raw.env || typeof raw.env !== 'object' || Array.isArray(raw.env))) {
    throw new BackendError(409, 'Explicit environment configuration and envConfirmation: true are required.');
  }

  const build = validateBuildConfig({
    gitUrl: raw.gitUrl,
    // Use the previously stored values as defaults so a partial save (e.g. only
    // env) does not silently reset a customized branch/path back to 'main'/'Dockerfile'.
    gitBranch: raw.gitBranch ?? app.git_branch ?? undefined,
    dockerfilePath: raw.dockerfilePath ?? app.dockerfile_path ?? undefined,
  });
  const runtime = runtimeOf(app);
  const port = validatePort(raw.port ?? runtime.port);

  const usernameInput = optionalString(raw.gitUsername, 'Git username', 256);
  const passwordInput = optionalString(raw.gitPassword, 'Git password', 512);
  const hasStoredPassword = Boolean(app.git_secret);
  const clearingCredentials = usernameInput === '' && !passwordInput;
  const username = clearingCredentials
    ? ''
    : (usernameInput ?? app.git_username ?? '');
  const password = passwordInput || undefined;

  if (!clearingCredentials) {
    validateCredentialPair(build.gitUrl, username, password, hasStoredPassword);
    if (!password && hasStoredPassword && username !== (app.git_username ?? '')) {
      throw new BackendError(400, 'Git password is required when changing the username');
    }
  }

  let gitSecret: string | null = app.git_secret ?? null;
  if (clearingCredentials) {
    gitSecret = null;
  } else if (password) {
    gitSecret = encryptPassword(password);
  }

  let env: Record<string, string> | undefined;
  if (raw.env !== undefined) {
    env = validateEnvInput(raw.env);
  }

  // Volume configuration is optional; when omitted the stored value is kept so
  // partial saves (e.g. only env) don't silently drop the storage setting.
  let volume: VolumeConfig | null;
  if (raw.volume !== undefined) {
    volume = validateVolumeInput(raw.volume);
    assertStorageQuota(app.user_id, app.id, volume);
  } else {
    volume = parseVolumeConfig(app.volume_config);
  }

  if (env) {
    await replaceEnv(app, env);
  }

  const nextRuntime: BackendRuntimeConfig = { ...runtime, port };
  db.prepare(
    `UPDATE apps
     SET git_url = ?, git_branch = ?, dockerfile_path = ?, git_username = ?, git_secret = ?,
         runtime_config = ?, volume_config = ?,
         env_confirmed = 1, project_config_revision = project_config_revision + 1
     WHERE id = ?`,
  ).run(
    build.gitUrl,
    build.gitBranch,
    build.dockerfilePath,
    username || null,
    gitSecret,
    JSON.stringify(nextRuntime),
    volume ? JSON.stringify(volume) : null,
    app.id,
  );

  const updated = db.prepare('SELECT * FROM apps WHERE id = ?').get(app.id) as AppRow;
  return readProjectConfig(updated);
}

export async function validateGitConnection(
  app: AppRow,
  input: unknown,
): Promise<{ branches: string[] }> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BackendError(400, 'Git connection details are required');
  }
  const raw = input as Record<string, unknown>;
  const build = validateBuildConfig({
    gitUrl: raw.gitUrl,
    gitBranch: 'main',
    dockerfilePath: 'Dockerfile',
  });

  const usernameInput = optionalString(raw.gitUsername, 'Git username', 256);
  const passwordInput = optionalString(raw.gitPassword, 'Git password', 512);
  const username = usernameInput || app.git_username || '';
  const password = passwordInput || (app.git_secret ? decryptPassword(app.git_secret) : '');

  if (password && !username) {
    throw new BackendError(400, 'Git username is required when a password is provided');
  }
  if ((username || password) && !isHttpUrl(build.gitUrl)) {
    throw new BackendError(400, 'Git username/password is only supported for http(s) URLs');
  }

  return getGitValidator().validate(build.gitUrl, { username, password });
}
