import { config, type BackendTier } from './config.js';
import { db } from './db.js';
import { parseImageRef } from './backend-image.js';
import { K8sApiError, getK8sApi, type K8sPod } from './k8s-client.js';
import {
  appSelector,
  deploymentManifest,
  envSecretName,
  hasRegistryCredentials,
  imagePullSecretManifest,
  parseRuntimeConfig,
  parseVolumeConfig,
  pvcManifest,
  pvcName,
  resourceNames,
  secretManifest,
  serviceManifest,
  type BackendRuntimeConfig,
  type VolumeConfig,
} from './k8s-templates.js';
import { allocateNodePort } from './nodeport-allocator.js';
import { scheduleRouteSync, syncRoutesNow } from './nginx-router-client.js';
import {
  attachPublishDeployment, beginPublish, failPublish, getPublishProgress, isPublishing,
  publishStep, recordStepLog, refreshPublishResult,
} from './publish-progress.js';

export class BackendError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'BackendError';
  }
}

export interface AppRow {
  id: number;
  app_identity: string | null;
  env_confirmed: number;
  user_id: number;
  slug: string;
  title: string;
  kind: string;
  desired_state: string;
  backend_status: string;
  active_deployment_id: number | null;
  generation: number;
  node_port: number | null;
  runtime_config: string | null;
  git_url?: string | null;
  git_branch?: string | null;
  dockerfile_path?: string | null;
  git_username?: string | null;
  git_secret?: string | null;
  ci_status?: string | null;
  ci_build_url?: string | null;
  ci_error?: string | null;
  ci_updated_at?: string | null;
  publish_progress?: string | null;
  project_config_revision?: number;
  volume_config?: string | null;
  created_at?: string;
}

export interface DeploymentRow {
  id: number;
  app_id: number;
  deployment_number: number;
  image_ref: string;
  image_digest: string;
  config_snapshot: string;
  status: string;
  node_port: number | null;
  failure_reason: string | null;
  created_by: number | null;
  git_commit: string | null;
  build_url: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

const RESERVED_ENV_NAMES = new Set(['PORT', 'HOME', 'PATH', 'NODE_ENV', 'HOSTNAME']);
const RESERVED_ENV_PREFIXES = ['KUBERNETES_', 'DEPLOYPAGES_'];
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ENV_KEYS = 64;
const MAX_ENV_KEY_LENGTH = 128;
const MAX_ENV_VALUE_LENGTH = 8192;
const MAX_ENV_TOTAL_BYTES = 64 * 1024;
const FATAL_WAITING_REASONS = new Set([
  'CrashLoopBackOff',
  'ImagePullBackOff',
  'InvalidImageName',
  'CreateContainerConfigError',
  'CreateContainerError',
  'RunContainerError',
]);
const OLD_POD_TIMEOUT_MS = 60_000;

// Per-app operation lock. Each acquisition returns a generation token; release
// only clears the lock if the caller still owns it (generation matches). This
// prevents a forcibly-cleared lock from being re-acquired by a delete, then
// silently dropped again when an interrupted operation's finally block runs an
// unconditional release.
const busy = new Map<number, number>();
let busyGeneration = 0;
const deleting = new Set<number>();
const operations = new Set<Promise<void>>();

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

export function isBackendEnabled(): boolean {
  return config.backend.enabled;
}

export function ensureBackendEnabled(): void {
  if (!config.backend.enabled) {
    throw new BackendError(403, 'Backend apps are not enabled on this server');
  }
}

export function isAppBusy(appId: number): boolean {
  return busy.has(appId);
}

export async function waitForBackendOperations(): Promise<void> {
  while (operations.size > 0) {
    await Promise.allSettled([...operations]);
  }
}

function acquire(appId: number, runId?: string): number {
  if (busy.has(appId) || (isPublishing(appId) && getPublishProgress(appId)?.runId !== runId)) {
    throw new BackendError(409, 'Another operation is in progress for this app');
  }
  const generation = ++busyGeneration;
  busy.set(appId, generation);
  return generation;
}

/**
 * Forcefully acquire the app lock for a terminal operation (deletion). Unlike
 * {@link acquire}, this does not fail when another operation is in progress:
 * it simply takes the lock so the background delete can proceed without
 * waiting on a deploy/start/stop that is about to be undone anyway. Returns a
 * generation token that release() checks, so the interrupted operation's
 * later release() becomes a no-op rather than dropping the delete's lock.
 */
function acquireForDelete(appId: number): number {
  const generation = ++busyGeneration;
  busy.set(appId, generation);
  return generation;
}

export async function withAppConfigurationLock<T>(appId: number, action: () => Promise<T>): Promise<T> {
  const generation = acquire(appId);
  try {
    return await action();
  } finally {
    release(appId, generation);
  }
}

export function checkConfigRevision(app: AppRow, expected: unknown): void {
  if (expected === undefined) return;
  if (!Number.isInteger(expected) || expected !== (app.project_config_revision ?? 0)) {
    throw new BackendError(409, 'Project configuration changed. Review the publish confirmation again.');
  }
}

function release(appId: number, generation: number): void {
  // Only clear the lock if the caller still owns it. A newer acquisition (e.g.
  // a delete that preempted this operation) must not be dropped here.
  if (busy.get(appId) === generation) {
    busy.delete(appId);
  }
}

function track(operation: Promise<void>): void {
  operations.add(operation);
  operation.finally(() => operations.delete(operation));
}

export function getApp(appId: number): AppRow | null {
  return (db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as AppRow | undefined) ?? null;
}

export function getAppBySlug(slug: string): AppRow | null {
  return (db.prepare('SELECT * FROM apps WHERE slug = ?').get(slug) as AppRow | undefined) ?? null;
}

export function requireBackendApp(appId: number): AppRow {
  const app = getApp(appId);
  if (!app || app.kind !== 'backend') {
    throw new BackendError(404, 'App not found');
  }
  return app;
}

export function validatePort(input: unknown): number {
  const port = Number(input);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new BackendError(400, 'Port must be an integer between 1024 and 65535');
  }
  return port;
}

export function validateRuntimeInput(input: unknown): BackendRuntimeConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BackendError(400, 'Runtime configuration is required');
  }
  const raw = input as Record<string, unknown>;
  const port = validatePort(raw.port);
  if (typeof raw.healthPath !== 'string' || !raw.healthPath.startsWith('/')) {
    throw new BackendError(400, 'Health path must start with /');
  }
  if (raw.healthPath.length > 256 || /\s/.test(raw.healthPath)) {
    throw new BackendError(400, 'Health path is invalid');
  }
  const tier = raw.tier;
  if (tier !== 'small' && tier !== 'medium' && tier !== 'large') {
    throw new BackendError(400, 'Tier must be small, medium or large');
  }
  return { port, healthPath: raw.healthPath, tier };
}

export function validateEnvInput(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BackendError(400, 'Environment variables must be an object');
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_ENV_KEYS) {
    throw new BackendError(400, `At most ${MAX_ENV_KEYS} environment variables are allowed`);
  }

  const env: Record<string, string> = {};
  let totalBytes = 0;
  for (const [key, value] of entries) {
    if (key.length > MAX_ENV_KEY_LENGTH || !ENV_KEY_RE.test(key)) {
      throw new BackendError(400, `Invalid environment variable name: ${key}`);
    }
    if (RESERVED_ENV_NAMES.has(key) || RESERVED_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) {
      throw new BackendError(400, `Environment variable name is reserved: ${key}`);
    }
    if (typeof value !== 'string') {
      throw new BackendError(400, `Environment variable ${key} must be a string`);
    }
    const trimmedValue = value.trim();
    if (trimmedValue.length > MAX_ENV_VALUE_LENGTH) {
      throw new BackendError(400, `Environment variable ${key} is too long`);
    }
    totalBytes += Buffer.byteLength(key) + Buffer.byteLength(trimmedValue);
    env[key] = trimmedValue;
  }
  if (totalBytes > MAX_ENV_TOTAL_BYTES) {
    throw new BackendError(400, 'Environment variables are too large');
  }
  return env;
}

export interface BackendUsage {
  appCount: number;
  cpuMillicores: number;
  memoryBytes: number;
  storageGi: number;
}

export function getBackendUsage(userId: number): BackendUsage {
  const rows = db
    .prepare(`SELECT runtime_config, volume_config FROM apps WHERE user_id = ? AND kind = 'backend'`)
    .all(userId) as Array<{ runtime_config: string | null; volume_config: string | null }>;

  const usage: BackendUsage = { appCount: rows.length, cpuMillicores: 0, memoryBytes: 0, storageGi: 0 };
  for (const row of rows) {
    const runtime = parseRuntimeConfig(row.runtime_config);
    const tier = config.backend.tiers[(runtime?.tier ?? 'small') as BackendTier];
    usage.cpuMillicores += tier.cpuMillicores;
    usage.memoryBytes += tier.memoryBytes;
    const vol = parseVolumeConfig(row.volume_config);
    if (vol?.enabled) usage.storageGi += vol.sizeGi;
  }
  return usage;
}

export function assertBackendCreationAllowed(userId: number, tier: BackendTier): void {
  const usage = getBackendUsage(userId);
  const quota = config.backend.quota;
  const tierResources = config.backend.tiers[tier];
  if (usage.appCount + 1 > quota.maxAppsPerUser) {
    throw new BackendError(403, 'Backend app quota exceeded');
  }
  if (usage.cpuMillicores + tierResources.cpuMillicores > quota.maxCpuMillicores) {
    throw new BackendError(403, 'Backend CPU quota exceeded');
  }
  if (usage.memoryBytes + tierResources.memoryBytes > quota.maxMemoryBytes) {
    throw new BackendError(403, 'Backend memory quota exceeded');
  }
}

export function getBackendDeployments(appId: number): DeploymentRow[] {
  return db
    .prepare('SELECT * FROM deployments WHERE app_id = ? ORDER BY deployment_number DESC')
    .all(appId) as DeploymentRow[];
}

export function backendEnvSecretName(app: AppRow): string {
  if (!app.app_identity) throw new BackendError(409, 'Backend app identity is missing; migration is required');
  return envSecretName(app.app_identity);
}

export function requireEnvConfirmed(app: AppRow): void {
  if (app.env_confirmed !== 1) {
    throw new BackendError(409, 'Confirm environment configuration before publishing (envConfirmation must be true).');
  }
  backendEnvSecretName(app);
}

export function deploymentEnvSecretName(app: AppRow, deployment: DeploymentRow): string {
  requireEnvConfirmed(app);
  let name: unknown;
  try { name = JSON.parse(deployment.config_snapshot)?.envSecretName; } catch { /* reject invalid snapshots */ }
  if (deployment.app_id !== app.id || name !== backendEnvSecretName(app)) {
    throw new BackendError(409, 'Deployment environment identity is missing or mismatched. A new explicit publish is required.');
  }
  return name as string;
}

export async function readBackendSecret(app: AppRow) {
  ensureBackendEnabled();
  const name = backendEnvSecretName(app);
  try {
    return await getK8sApi().getSecret(name);
  } catch {
    throw new BackendError(503, 'Could not read environment configuration. Check Kubernetes connectivity and permissions; saved values were not changed.');
  }
}

export async function writeBackendEnv(app: AppRow, env: Record<string, string>, removed: string[] = []): Promise<void> {
  ensureBackendEnabled();
  const name = backendEnvSecretName(app);
  try {
    await getK8sApi().applySecret(secretManifest({ appId: app.id, envSecretName: name, env }), removed);
  } catch {
    throw new BackendError(503, 'Could not save environment configuration. Retry before publishing.');
  }
}

async function requireBackendSecret(app: AppRow) {
  const secret = await readBackendSecret(app);
  if (!secret) {
    throw new BackendError(503, 'Environment configuration is unavailable. Explicitly save it before publishing.');
  }
  return secret;
}

export async function getBackendEnv(appId: number): Promise<Record<string, string>> {
  const app = requireBackendApp(appId);
  if (app.env_confirmed !== 1) return {};
  const secret = await requireBackendSecret(app);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(secret.data ?? {})) {
    env[key] = Buffer.from(value, 'base64').toString('utf8');
  }
  return env;
}

export async function getBackendEnvKeys(appId: number): Promise<string[]> {
  const app = requireBackendApp(appId);
  if (app.env_confirmed !== 1) return [];
  const secret = await requireBackendSecret(app);
  return Object.keys(secret.data ?? {}).sort();
}

interface EnqueueParams {
  imageRef: string;
  imageDigest: string;
  runtime: BackendRuntimeConfig;
  createdBy: number | null;
  gitCommit?: string | null;
  buildUrl?: string | null;
  runId?: string;
}

function enqueueDeployment(app: AppRow, params: EnqueueParams): { deploymentId: number; nodePort: number } {
  if (config.backend.nodeIps.length === 0) {
    throw new BackendError(503, 'No Kubernetes node IPs are configured');
  }

  requireEnvConfirmed(app);
  const generation = acquire(app.id, params.runId);
  const progress = params.runId ? getPublishProgress(app.id)! : beginPublish(app.id, 'manual');
  params.runId = progress.runId;
  publishStep(app.id, progress.runId, 'queued', 'succeeded');
  publishStep(app.id, progress.runId, 'enqueue', 'running');
  let deploymentId: number;
  let nodePort: number;
  try {
    let port = app.node_port;
    if (port === null) {
      // Allocate and reserve the port atomically. allocateNodePort reads the
      // set of used ports and this UPDATE writes one; without a transaction two
      // concurrent requests could both read the same free port. Wrap in a
      // transaction so the read + reserve are serialized.
      port = db.transaction(() => {
        const allocated = allocateNodePort();
        if (allocated === null) {
          throw new BackendError(503, 'No NodePort is available');
        }
        db.prepare('UPDATE apps SET node_port = ? WHERE id = ?').run(allocated, app.id);
        return allocated;
      })();
    }
    nodePort = port;

    const last = db
      .prepare('SELECT MAX(deployment_number) as max FROM deployments WHERE app_id = ?')
      .get(app.id) as { max: number | null };
    const deploymentNumber = (last.max ?? 0) + 1;

    const result = db
      .prepare(
        `INSERT INTO deployments
           (app_id, deployment_number, image_ref, image_digest, config_snapshot, status, node_port, created_by, git_commit, build_url)
         VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      )
      .run(
        app.id,
        deploymentNumber,
        params.imageRef,
        params.imageDigest,
        JSON.stringify({ ...params.runtime, envSecretName: backendEnvSecretName(app), projectConfigRevision: app.project_config_revision ?? 0 }),
        nodePort,
        params.createdBy,
        params.gitCommit ?? null,
        params.buildUrl ?? null,
      );
    deploymentId = Number(result.lastInsertRowid);

    db.prepare(
      `UPDATE apps SET generation = generation + 1, backend_status = 'deploying' WHERE id = ?`,
    ).run(app.id);
    attachPublishDeployment(app.id, progress.runId, deploymentId);
    publishStep(app.id, progress.runId, 'enqueue', 'succeeded');
  } catch (error) {
    failPublish(app.id, progress.runId);
    release(app.id, generation);
    throw error;
  }

  const operation = executeDeploy(app.id, deploymentId, params)
    .catch(error => {
      console.error(`[backend] deploy app ${app.id} failed:`, error instanceof Error ? error.message : error);
    })
    .finally(() => release(app.id, generation));
  track(operation);

  return { deploymentId, nodePort };
}

export function requestDeploy(
  appId: number,
  params: {
    image: string;
    createdBy: number | null;
    gitCommit?: string | null;
    buildUrl?: string | null;
    runId?: string;
    expectedConfigRevision?: unknown;
  },
): { deploymentId: number } {
  ensureBackendEnabled();
  const app = requireBackendApp(appId);
  requireEnvConfirmed(app);
  checkConfigRevision(app, params.expectedConfigRevision);
  const runtime = parseRuntimeConfig(app.runtime_config);
  if (!runtime) {
    throw new BackendError(409, 'App runtime configuration is invalid');
  }

  const parsed = parseImageRef(params.image, config.backend.registryPrefixes);
  if (!parsed.ok) {
    throw new BackendError(400, parsed.error);
  }

  const result = enqueueDeployment(app, {
    imageRef: parsed.ref,
    imageDigest: parsed.digest,
    runtime,
    createdBy: params.createdBy,
    gitCommit: params.gitCommit,
    buildUrl: params.buildUrl,
    runId: params.runId,
  });
  return { deploymentId: result.deploymentId };
}

export function requestRollback(
  appId: number,
  deploymentNumber: number,
  createdBy: number | null,
): { deploymentId: number } {
  ensureBackendEnabled();
  const app = requireBackendApp(appId);
  requireEnvConfirmed(app);
  const target = db
    .prepare('SELECT * FROM deployments WHERE app_id = ? AND deployment_number = ?')
    .get(appId, deploymentNumber) as DeploymentRow | undefined;
  if (!target) {
    throw new BackendError(404, 'Deployment not found');
  }
  deploymentEnvSecretName(app, target);
  const runtime = parseRuntimeConfig(app.runtime_config);
  if (!runtime) {
    throw new BackendError(409, 'App runtime configuration is invalid');
  }

  const result = enqueueDeployment(app, {
    imageRef: target.image_ref,
    imageDigest: target.image_digest,
    runtime,
    createdBy,
  });
  return { deploymentId: result.deploymentId };
}

async function executeDeploy(appId: number, deploymentId: number, params: EnqueueParams): Promise<void> {
  const api = getK8sApi();
  const app = requireBackendApp(appId);
  const names = resourceNames(appId, app.slug);
  const runId = params.runId!;
  db.prepare(
    `UPDATE deployments SET status = 'deploying', started_at = datetime('now') WHERE id = ?`,
  ).run(deploymentId);

  try {
    const deployment = db.prepare('SELECT * FROM deployments WHERE id = ?').get(deploymentId) as DeploymentRow;
    const envSecretName = deploymentEnvSecretName(app, deployment);
    // Validate env before stopping a running workload; never manufacture an empty replacement.
    publishStep(appId, runId, 'secret', 'running');
    await requireBackendSecret(app);
    await ensureImagePullSecret();
    publishStep(appId, runId, 'secret', 'succeeded');
    publishStep(appId, runId, 'stop', 'running');
    const existing = await api.getDeployment(names.deployment);
    if (existing) {
      await api.applyDeployment(scaleManifest(appId, app.slug, 0));
      await waitForPodsGone(appId, OLD_POD_TIMEOUT_MS);
    }
    publishStep(appId, runId, 'stop', existing ? 'succeeded' : 'skipped');

    publishStep(appId, runId, 'service', 'running');
    await ensureService(appId, app.slug, deploymentId, params.runtime.port);
    refreshPublishResult(appId, runId);
    publishStep(appId, runId, 'service', 'succeeded');

    publishStep(appId, runId, 'volume', 'running');
    const volume = await ensureVolume(app);
    publishStep(appId, runId, 'volume', volume ? 'succeeded' : 'skipped');

    publishStep(appId, runId, 'workload', 'running');
    await api.applyDeployment(
      deploymentManifest({ appId, slug: app.slug, deploymentId, envSecretName, imageRef: params.imageRef, runtime: params.runtime, replicas: 1, volume }),
    );
    publishStep(appId, runId, 'workload', 'succeeded');
    publishStep(appId, runId, 'ready', 'running');
    const ready = await waitForReady(appId, app.slug, deploymentId);
    if (!ready.ok) {
      recordStepLog(appId, runId, 'ready', ready.reason);
      throw new Error(ready.reason);
    }
    publishStep(appId, runId, 'ready', 'succeeded');
    markDeploymentReady(appId, deploymentId);
    refreshPublishResult(appId, runId);
  } catch (error) {
    markDeploymentFailed(appId, deploymentId, describeError(error));
    failPublish(appId, runId);
    throw error;
  }
  await finishPublishRouting(appId, runId);
}

export async function finishPublishRouting(appId: number, runId: string): Promise<void> {
  publishStep(appId, runId, 'route', 'running');
  try {
    await syncRoutesNow();
  } catch (error) {
    failPublish(appId, runId);
    console.error('[backend] route sync failed after successful deploy:', describeError(error));
  }
}

function markDeploymentReady(appId: number, deploymentId: number): void {
  const transaction = db.transaction(() => {
    db.prepare(
      `UPDATE deployments SET status = 'superseded' WHERE app_id = ? AND id <> ? AND status = 'ready'`,
    ).run(appId, deploymentId);
    db.prepare(
      `UPDATE deployments
       SET status = 'ready', failure_reason = NULL, finished_at = datetime('now')
       WHERE id = ?`,
    ).run(deploymentId);
    db.prepare(
      `UPDATE apps
       SET active_deployment_id = ?, desired_state = 'running', backend_status = 'running',
           runtime_config = COALESCE(
             (SELECT config_snapshot FROM deployments WHERE id = ?),
             runtime_config
           )
       WHERE id = ?`,
    ).run(deploymentId, deploymentId, appId);
  });
  transaction();
}

export function convergeDeploymentReady(appId: number, deploymentId: number): void {
  markDeploymentReady(appId, deploymentId);
}

function markDeploymentFailed(appId: number, deploymentId: number, reason: string): void {
  const transaction = db.transaction(() => {
    db.prepare(
      `UPDATE deployments
       SET status = 'failed', failure_reason = ?, finished_at = datetime('now')
       WHERE id = ?`,
    ).run(reason.slice(0, 2000), deploymentId);
    db.prepare(`UPDATE apps SET backend_status = 'failed' WHERE id = ?`).run(appId);
  });
  transaction();
}

function scaleManifest(appId: number, slug: string, replicas: number): Record<string, unknown> {
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: resourceNames(appId, slug).deployment,
      namespace: config.backend.kubernetes.namespace,
    },
    spec: { replicas },
  };
}

/**
 * Ensure a dockerconfigjson imagePullSecret exists in the namespace so pods can
 * pull from the private registry. Recreated from the configured ACR credentials
 * on every deploy so password rotations are picked up automatically.
 */
async function ensureImagePullSecret(): Promise<void> {
  if (!hasRegistryCredentials() || !config.backend.imagePullSecret) return;
  const { registryUsername, registryPassword } = config.backend.build;
  await getK8sApi().applySecret(
    imagePullSecretManifest({ name: config.backend.imagePullSecret, username: registryUsername, password: registryPassword }),
  );
}

async function ensureService(appId: number, slug: string, deploymentId: number, port: number): Promise<void> {
  const api = getK8sApi();
  const app = requireBackendApp(appId);
  let nodePort = app.node_port;
  if (nodePort === null) {
    throw new BackendError(503, 'App has no NodePort assigned');
  }

  const tried = new Set<number>();
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await api.applyService(serviceManifest({ appId, slug, port, nodePort }));
      if (nodePort !== app.node_port) {
        db.prepare('UPDATE apps SET node_port = ? WHERE id = ?').run(nodePort, appId);
        db.prepare('UPDATE deployments SET node_port = ? WHERE id = ?').run(nodePort, deploymentId);
      }
      return;
    } catch (error) {
      const isPortConflict =
        error instanceof K8sApiError &&
        (error.status === 409 || error.status === 422) &&
        /node\s*port/i.test(error.message);
      if (!isPortConflict) throw error;

      tried.add(nodePort);
      const next = allocateNodePort(tried);
      if (next === null) {
        throw new BackendError(503, 'No NodePort is available');
      }
      nodePort = next;
    }
  }
  throw new BackendError(503, 'Could not allocate a NodePort');
}

/**
 * Ensure the app's data volume PVC exists and is Bound before the workload is
 * applied. Returns the volume mount descriptor to pass into the Deployment
 * manifest, or null when storage is not enabled for this app.
 *
 * The PVC is named after the immutable app identity, so it survives redeploys,
 * rollbacks and pod restarts while remaining stable for the lifetime of the
 * app. When the PVC already exists (e.g. from a previous deploy) it is reused
 * as-is so data is preserved across redeploys.
 */
async function ensureVolume(app: AppRow): Promise<{ claimName: string; mountPath: string } | null> {
  const vol = parseVolumeConfig(app.volume_config);
  if (!vol?.enabled) return null;
  if (!app.app_identity) {
    throw new BackendError(409, 'Backend app identity is missing; migration is required');
  }

  const api = getK8sApi();
  const name = pvcName(app.app_identity);
  const existing = await api.getPvc(name);
  if (!existing) {
    await api.applyPvc(
      pvcManifest({ appIdentity: app.app_identity, appId: app.id, sizeGi: vol.sizeGi }),
    );
  }
  // Wait for the PVC to bind. With a NAS CSI dynamic provisioner this is
  // typically a few seconds; if it never binds (e.g. StorageClass misconfigured)
  // the deploy fails with a clear reason instead of hanging on pod scheduling.
  await waitForPvcBound(name);
  return { claimName: name, mountPath: vol.mountPath };
}

async function waitForPvcBound(name: string): Promise<void> {
  const api = getK8sApi();
  const deadline = Date.now() + config.backend.storage.bindTimeoutMs;
  while (Date.now() < deadline) {
    const pvc = await api.getPvc(name);
    if (pvc?.status?.phase === 'Bound') return;
    if (pvc && pvc.status?.phase && pvc.status.phase !== 'Pending' && pvc.status.phase !== 'Bound') {
      throw new BackendError(503, `Persistent volume claim ${name} is in unexpected phase: ${pvc.status.phase}`);
    }
    await sleep(config.backend.pollIntervalMs);
  }
  throw new BackendError(503, `Persistent volume claim ${name} did not bind in time. Check the StorageClass and NAS provisioner.`);
}

interface ReadyResult {
  ok: boolean;
  reason: string;
}

async function waitForReady(appId: number, slug: string, deploymentId?: number): Promise<ReadyResult> {
  const api = getK8sApi();
  const names = resourceNames(appId, slug);
  const selector = appSelector(appId);
  const deadline = Date.now() + config.backend.deployTimeoutMs;
  let lastError = '';

  while (Date.now() < deadline) {
    try {
      const [deployment, pods] = await Promise.all([
        api.getDeployment(names.deployment),
        api.listPods(selector),
      ]);

      const targetPods = deploymentId === undefined ? pods : pods.filter(pod =>
        pod.metadata.labels?.['deploypages.io/deployment-id'] === String(deploymentId));
      const fatal = fatalPodReason(targetPods);
      if (fatal) {
        const events = await collectFailureMessages(pods);
        return { ok: false, reason: [`Pod failed: ${fatal}`, ...events].join('; ') };
      }

      const hasReadyPod = targetPods.some(pod => !pod.metadata.deletionTimestamp && isPodReady(pod));
      const targetMatches = deploymentId === undefined ||
        deployment?.metadata.labels?.['deploypages.io/deployment-id'] === String(deploymentId);
      const observed = (deployment?.status?.observedGeneration ?? 0) >= (deployment?.metadata.generation ?? 0);
      if (targetMatches && observed && hasReadyPod && (deployment?.status?.availableReplicas ?? 0) >= 1) {
        return { ok: true, reason: '' };
      }
    } catch (error) {
      lastError = describeError(error);
    }
    await sleep(config.backend.pollIntervalMs);
  }

  const pods = await api.listPods(selector).catch(() => [] as K8sPod[]);
  const events = await collectFailureMessages(pods);
  const reason = [
    `Timed out waiting for the pod to become ready${
      lastError ? ` (${lastError})` : ''
    }`,
    ...events,
  ].join('; ');
  return { ok: false, reason };
}

async function collectFailureMessages(pods: K8sPod[]): Promise<string[]> {
  const messages = new Set<string>();
  for (const pod of pods.slice(0, 3)) {
    for (const status of pod.status?.containerStatuses ?? []) {
      const waiting = status.state?.waiting;
      if (waiting?.message) messages.add(`${waiting.reason || 'Waiting'}: ${waiting.message}`);
    }
    try {
      for (const message of await getK8sApi().podFailureMessages(pod.metadata.name)) {
        messages.add(message);
      }
    } catch {
      // Events are best-effort diagnostics.
    }
  }
  return [...messages].slice(-5);
}

function isPodReady(pod: K8sPod): boolean {
  const statuses = pod.status?.containerStatuses;
  if (!statuses || statuses.length === 0) return false;
  return statuses.every(status => status.ready);
}

function fatalPodReason(pods: K8sPod[]): string | null {
  for (const pod of pods) {
    for (const status of pod.status?.containerStatuses ?? []) {
      const waiting = status.state?.waiting;
      if (waiting?.reason && FATAL_WAITING_REASONS.has(waiting.reason)) {
        return `${waiting.reason}${waiting.message ? `: ${waiting.message}` : ''}`;
      }
    }
  }
  return null;
}

async function waitForPodsGone(appId: number, timeoutMs: number): Promise<void> {
  const api = getK8sApi();
  const selector = appSelector(appId);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pods = await api.listPods(selector);
    if (pods.length === 0) return;
    await sleep(config.backend.pollIntervalMs);
  }
  throw new Error('Previous pod did not terminate in time');
}

export function requestStop(appId: number): void {
  ensureBackendEnabled();
  const app = requireBackendApp(appId);
  const generation = acquire(appId);

  const operation = (async () => {
    db.prepare(
      `UPDATE apps SET desired_state = 'stopped', backend_status = 'stopped' WHERE id = ?`,
    ).run(appId);
    const api = getK8sApi();
    try {
      const deployment = await api.getDeployment(resourceNames(appId, app.slug).deployment);
      if (deployment) {
        await api.applyDeployment(scaleManifest(appId, app.slug, 0));
        await waitForPodsGone(appId, OLD_POD_TIMEOUT_MS);
      }
    } catch (error) {
      console.error(
        `[backend] stop app ${appId} could not scale down:`,
        error instanceof Error ? error.message : error,
      );
    }
    scheduleRouteSync();
  })()
    .catch(error => {
      console.error(`[backend] stop app ${appId} failed:`, error instanceof Error ? error.message : error);
    })
    .finally(() => release(appId, generation));
  track(operation);
}

export function requestStart(appId: number): void {
  ensureBackendEnabled();
  const app = requireBackendApp(appId);
  const active = activeDeployment(app);
  if (!active) {
    throw new BackendError(409, 'App has no successful deployment to start');
  }
  deploymentEnvSecretName(app, active);
  const generation = acquire(appId);

  const operation = (async () => {
    db.prepare(
      `UPDATE apps SET desired_state = 'running', backend_status = 'deploying' WHERE id = ?`,
    ).run(appId);
    await applyActiveDeployment(app, active);
    const ready = await waitForReady(appId, app.slug);
    if (!ready.ok) {
      markAppFailed(appId, ready.reason);
      throw new Error(ready.reason);
    }
    db.prepare(`UPDATE apps SET backend_status = 'running' WHERE id = ?`).run(appId);
    scheduleRouteSync();
  })()
    .catch(error => {
      console.error(`[backend] start app ${appId} failed:`, error instanceof Error ? error.message : error);
    })
    .finally(() => release(appId, generation));
  track(operation);
}

export function requestRestart(appId: number): void {
  ensureBackendEnabled();
  const app = requireBackendApp(appId);
  const active = activeDeployment(app);

  if (app.desired_state !== 'running' || !active) {
    requestStart(appId);
    return;
  }

  deploymentEnvSecretName(app, active);
  const generation = acquire(appId);
  const operation = (async () => {
    await requireBackendSecret(app);
    db.prepare(`UPDATE apps SET backend_status = 'deploying' WHERE id = ?`).run(appId);
    const api = getK8sApi();
    const pods = await api.listPods(appSelector(appId));
    for (const pod of pods) {
      await api.deletePod(pod.metadata.name);
    }
    await waitForPodsGone(appId, OLD_POD_TIMEOUT_MS);
    const ready = await waitForReady(appId, app.slug);
    if (!ready.ok) {
      markAppFailed(appId, ready.reason);
      throw new Error(ready.reason);
    }
    db.prepare(`UPDATE apps SET backend_status = 'running' WHERE id = ?`).run(appId);
  })()
    .catch(error => {
      console.error(
        `[backend] restart app ${appId} failed:`,
        error instanceof Error ? error.message : error,
      );
    })
    .finally(() => release(appId, generation));
  track(operation);
}

function activeDeployment(app: AppRow): DeploymentRow | null {
  if (app.active_deployment_id === null) return null;
  return (
    (db
      .prepare('SELECT * FROM deployments WHERE id = ?')
      .get(app.active_deployment_id) as DeploymentRow | undefined) ?? null
  );
}

export function getActiveDeployment(app: AppRow): DeploymentRow | null {
  return activeDeployment(app);
}

async function applyActiveDeployment(app: AppRow, deployment: DeploymentRow): Promise<void> {
  const envSecretName = deploymentEnvSecretName(app, deployment);
  const runtime =
    parseRuntimeConfig(deployment.config_snapshot) ?? parseRuntimeConfig(app.runtime_config);
  if (!runtime) {
    throw new BackendError(409, 'Deployment configuration is invalid');
  }
  const api = getK8sApi();
  await requireBackendSecret(app);
  await ensureImagePullSecret();
  if (app.node_port === null) {
    throw new BackendError(503, 'App has no NodePort assigned');
  }

  // Reuse the existing PVC if storage is enabled and the claim already exists.
  // Start/restart never creates a PVC: that only happens during a full deploy so
  // a fresh volume is provisioned once and then preserved across restarts.
  let volume: { claimName: string; mountPath: string } | null = null;
  const vol = parseVolumeConfig(app.volume_config);
  if (vol?.enabled && app.app_identity) {
    const name = pvcName(app.app_identity);
    const existing = await api.getPvc(name).catch(() => null);
    if (existing?.status?.phase === 'Bound') {
      volume = { claimName: name, mountPath: vol.mountPath };
    }
  }

  await api.applyService(
    serviceManifest({ appId: app.id, slug: app.slug, port: runtime.port, nodePort: app.node_port }),
  );
  await api.applyDeployment(
    deploymentManifest({
      appId: app.id,
      slug: app.slug,
      deploymentId: deployment.id,
      envSecretName,
      imageRef: deployment.image_ref,
      runtime,
      replicas: 1,
      volume,
    }),
  );
}

function markAppFailed(appId: number, reason: string): void {
  console.error(`[backend] app ${appId} failed: ${reason}`);
  db.prepare(`UPDATE apps SET backend_status = 'failed' WHERE id = ?`).run(appId);
}

export function markAppFailedForReconcile(appId: number, reason: string): void {
  markAppFailed(appId, reason);
}

export interface AppRuntimeState {
  ready: boolean;
  fatalReason: string | null;
  podCount: number;
}

export async function inspectApp(appId: number, slug: string, deploymentId?: number): Promise<AppRuntimeState> {
  const api = getK8sApi();
  const [deployment, pods] = await Promise.all([
    api.getDeployment(resourceNames(appId, slug).deployment),
    api.listPods(appSelector(appId)),
  ]);
  const targetPods = deploymentId === undefined ? pods : pods.filter(pod =>
    pod.metadata.labels?.['deploypages.io/deployment-id'] === String(deploymentId));
  const targetMatches = deploymentId === undefined ||
    deployment?.metadata.labels?.['deploypages.io/deployment-id'] === String(deploymentId);
  const observed = (deployment?.status?.observedGeneration ?? 0) >= (deployment?.metadata.generation ?? 0);
  const hasReadyPod = targetPods.some(pod => !pod.metadata.deletionTimestamp && isPodReady(pod));
  return {
    ready: targetMatches && observed && hasReadyPod && (deployment?.status?.availableReplicas ?? 0) >= 1,
    fatalReason: fatalPodReason(targetPods),
    podCount: targetPods.length,
  };
}

export async function setDesiredReplicas(appId: number, slug: string, replicas: number): Promise<void> {
  await getK8sApi().applyDeployment(scaleManifest(appId, slug, replicas));
}

export async function reapplyActiveDeployment(appId: number): Promise<void> {
  const app = requireBackendApp(appId);
  const active = activeDeployment(app);
  if (!active) {
    throw new BackendError(409, 'App has no successful deployment');
  }
  await applyActiveDeployment(app, active);
}

export function markDeploymentFailedForReconcile(
  appId: number,
  deploymentId: number,
  reason: string,
): void {
  markDeploymentFailed(appId, deploymentId, reason);
  const progress = getPublishProgress(appId);
  if (progress?.deploymentId === deploymentId) failPublish(appId, progress.runId, 'platform_restarted');
}

/**
 * Mark a backend app for deletion and return immediately. The actual Kubernetes
 * cleanup runs asynchronously so the caller (HTTP request) can respond right
 * away and the UI can show a "deleting" state instead of blocking for tens of
 * seconds while pods terminate.
 *
 * Deletion is a terminal operation and takes priority over other in-flight
 * operations: if the app is already busy deploying/starting/stopping, the
 * background delete still proceeds once (or interrupts) that operation rather
 * than rejecting the request with a 409.
 */
export function deleteBackendApp(appId: number): void {
  ensureBackendEnabled();
  const app = requireBackendApp(appId);

  // A background deletion is already in flight for this app. The reconciler may
  // re-discover a deleting app before its row is gone; just let the existing
  // task finish instead of spawning a duplicate performDelete.
  if (deleting.has(appId)) return;

  // Mark the app as deleting synchronously so any subsequent status poll, UI
  // refresh, or reconciler pass sees the terminal state immediately. This is
  // also what lets the frontend close the confirm dialog at once.
  db.prepare(
    `UPDATE apps SET desired_state = 'deleted', backend_status = 'deleting' WHERE id = ?`,
  ).run(appId);

  // If another operation currently holds the lock, we still want deletion to
  // proceed. Preempt it by acquiring the delete lock directly (a new
  // generation); the in-flight deploy/start/stop will complete against a DB row
  // that is already marked deleting, and its release() will be a no-op because
  // its generation no longer matches — so it cannot drop the delete's lock.
  const deleteGeneration = acquireForDelete(appId);
  deleting.add(appId);

  const operation = (async () => {
    try {
      await performDelete(app);
    } finally {
      release(appId, deleteGeneration);
      deleting.delete(appId);
    }
  })()
    .catch(error => {
      console.error(`[backend] delete app ${appId} failed:`, error instanceof Error ? error.message : error);
    });
  track(operation);
}

/**
 * Synchronously perform backend app deletion, waiting for all Kubernetes
 * resources to be cleaned up before returning. Used by callers that need the
 * app fully gone before proceeding (e.g. admin user deletion must not race
 * with the background cleanup). For the normal UI delete flow, prefer
 * {@link deleteBackendApp} which returns immediately.
 */
export async function deleteBackendAppSync(appId: number): Promise<void> {
  ensureBackendEnabled();
  const app = requireBackendApp(appId);
  if (deleting.has(appId)) {
    // A background deletion was already scheduled; wait for the tracked
    // operation to finish instead of running a second performDelete.
    await waitForBackendOperations();
    return;
  }
  db.prepare(
    `UPDATE apps SET desired_state = 'deleted', backend_status = 'deleting' WHERE id = ?`,
  ).run(appId);
  const deleteGeneration = acquireForDelete(appId);
  deleting.add(appId);
  try {
    await performDelete(app);
  } finally {
    release(appId, deleteGeneration);
    deleting.delete(appId);
  }
}

async function performDelete(app: AppRow): Promise<void> {
  const api = getK8sApi();
  const names = resourceNames(app.id, app.slug);

  console.log(`[backend] deleting app ${app.id} (${app.slug})`);
  const deployment = await api.getDeployment(names.deployment);
  if (deployment) {
    await api.applyDeployment(scaleManifest(app.id, app.slug, 0));
    await waitForPodsGone(app.id, OLD_POD_TIMEOUT_MS);
  }

  await api.deleteDeployment(names.deployment);
  await api.deleteService(names.service);
  await api.deleteSecret(backendEnvSecretName(app));

  // Delete the data volume PVC last so the NAS CSI driver reclaims the
  // subdirectory only after the workload that was using it is gone. Best-effort:
  // a failure here must not block the DB row deletion, otherwise the app would
  // be stuck "deleting" forever over a stale volume. The PVC can be cleaned up
  // manually or by a future reconcile pass.
  if (app.app_identity) {
    try {
      await api.deletePvc(pvcName(app.app_identity));
    } catch (error) {
      console.error(
        `[backend] delete pvc for app ${app.id} failed (continuing):`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  const transaction = db.transaction(() => {
    db.prepare('DELETE FROM deployments WHERE app_id = ?').run(app.id);
    db.prepare('DELETE FROM apps WHERE id = ?').run(app.id);
  });
  transaction();

  try {
    await syncRoutesNow();
  } catch (error) {
    console.error(
      '[backend] route sync failed after delete (will retry):',
      error instanceof Error ? error.message : error,
    );
  }
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
