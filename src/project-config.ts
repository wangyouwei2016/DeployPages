import { type BackendTier } from './config.js';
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
  type BackendRuntimeConfig,
} from './k8s-templates.js';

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
  volumePath: null;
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
      volumePath: null,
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
  return withAppConfigurationLock(app.id, () => {
    const latest = db.prepare('SELECT * FROM apps WHERE id = ?').get(app.id) as AppRow;
    return saveProjectConfigLocked(latest, input);
  });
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
    gitBranch: raw.gitBranch,
    dockerfilePath: raw.dockerfilePath,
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

  if (env) {
    await replaceEnv(app, env);
  }

  const nextRuntime: BackendRuntimeConfig = { ...runtime, port };
  db.prepare(
    `UPDATE apps
     SET git_url = ?, git_branch = ?, dockerfile_path = ?, git_username = ?, git_secret = ?,
         runtime_config = ?, env_confirmed = 1, project_config_revision = project_config_revision + 1
     WHERE id = ?`,
  ).run(
    build.gitUrl,
    build.gitBranch,
    build.dockerfilePath,
    username || null,
    gitSecret,
    JSON.stringify(nextRuntime),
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
