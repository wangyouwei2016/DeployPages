import { type BackendTier } from './config.js';
import { db } from './db.js';
import {
  BackendError,
  getBackendEnv,
  isAppBusy,
  validateEnvInput,
  validatePort,
  type AppRow,
} from './backend-service.js';
import { buildImageRepo, isCiEnabled, validateBuildConfig } from './ci-service.js';
import { decryptPassword, encryptPassword } from './credential-crypto.js';
import { getGitValidator } from './git-validate.js';
import { getK8sApi } from './k8s-client.js';
import {
  parseRuntimeConfig,
  resourceNames,
  secretManifest,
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
  envError?: string;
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
  let env: Record<string, string> = {};
  let envError: string | undefined;
  try {
    env = await getBackendEnv(app.id);
  } catch (error) {
    envError = error instanceof Error ? error.message : String(error);
  }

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
      envSecretName: resourceNames(app.id).secret,
      ...(envError ? { envError } : {}),
      volumePath: null,
    },
    build: {
      enabled: isCiEnabled(),
      imageRepo: buildImageRepo(app.slug),
    },
  };
}

async function replaceEnv(appId: number, env: Record<string, string>): Promise<void> {
  const api = getK8sApi();
  const existing = await getBackendEnv(appId);
  if (Object.keys(env).length === 0) {
    if (Object.keys(existing).length > 0) {
      await api.deleteSecret(resourceNames(appId).secret);
    }
    return;
  }
  const removed = Object.keys(existing).filter(key => !(key in env));
  await api.applySecret(secretManifest({ appId, env }), removed);
}

export async function saveProjectConfig(
  app: AppRow,
  input: unknown,
): Promise<ProjectConfigView> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BackendError(400, 'Project configuration is required');
  }
  const raw = input as Record<string, unknown>;

  const build = validateBuildConfig({
    gitUrl: raw.gitUrl,
    gitBranch: raw.gitBranch,
    dockerfilePath: raw.dockerfilePath,
  });
  const runtime = runtimeOf(app);
  const port = validatePort(raw.port ?? runtime.port);

  if (isAppBusy(app.id)) {
    throw new BackendError(409, 'Another operation is in progress for this app');
  }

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
    await replaceEnv(app.id, env);
  }

  const nextRuntime: BackendRuntimeConfig = { ...runtime, port };
  db.prepare(
    `UPDATE apps
     SET git_url = ?, git_branch = ?, dockerfile_path = ?, git_username = ?, git_secret = ?,
         runtime_config = ?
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
