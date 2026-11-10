import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import { migrateBackendAppIdentities } from './migrate.js';
import { Readable } from 'stream';
import type { IncomingMessage } from 'http';
import { app } from './index.js';
import { db } from './db.js';
import { config } from './config.js';
import {
  K8sApiError,
  setK8sApiForTests,
  type K8sApi,
  type K8sDeployment,
  type K8sDeploymentListItem,
  type K8sPod,
  type K8sService,
} from './k8s-client.js';
import {
  resetRouterSyncStateForTests,
  syncRoutesNow,
  setNginxRouterForTests,
  type NginxRouteSnapshot,
  type NginxRouter,
} from './nginx-router-client.js';
import { allocateNodePort, isNodePortFree, usedNodePorts } from './nodeport-allocator.js';
import { parseImageRef } from './backend-image.js';
import { appSelector, deploymentManifest, envSecretName, imagePullSecretManifest, resourceNames } from './k8s-templates.js';
import {
  beginPublish, confirmPublishRoutes, failPublish, getPublishProgress,
  publishStep, updatePublish,
} from './publish-progress.js';
import {
  BackendError,
  backendEnvSecretName,
  requireBackendApp,
  readBackendSecret,
  writeBackendEnv,
  reapplyActiveDeployment,
  requestRollback,
  inspectApp,
  requestDeploy,
  requestStop,
  validateEnvInput,
  validateRuntimeInput,
  waitForBackendOperations,
} from './backend-service.js';
import { reconcileBackendApps } from './backend-reconciler.js';
import { KubeConnectionError } from './k8s-connection.js';
import {
  BuildError,
  setBuildRunnerForTests,
  type BuildOutputCallback,
  type BuildRequest,
  type BuildResult,
  type BuildRunner,
  type BuildStepCallback,
} from './build-runner.js';
import { resetStaleBuilds, validateBuildConfig, waitForBuildQueue } from './ci-service.js';
import {
  setGitValidatorForTests,
  type GitAuth,
  type GitValidator,
} from './git-validate.js';

const digest = 'a'.repeat(64);
const secondDigest = 'b'.repeat(64);
const image = `registry.example.com/team/api@sha256:${digest}`;
const secondImage = `registry.example.com/team/api@sha256:${secondDigest}`;

class FakeNginxRouter implements NginxRouter {
  snapshots: NginxRouteSnapshot[] = [];
  error: Error | null = null;
  gate: Promise<void> | null = null;
  release: (() => void) | null = null;

  hold(): void {
    this.gate = new Promise(resolve => { this.release = resolve; });
  }

  async sync(snapshot: NginxRouteSnapshot): Promise<void> {
    this.snapshots.push(snapshot);
    if (this.gate) await this.gate;
    if (this.error) throw this.error;
  }
}

class FakeK8sApi implements K8sApi {
  deployments = new Map<string, K8sDeployment>();
  services = new Map<string, K8sService>();
  secrets = new Map<string, { data?: Record<string, string> }>();
  secretReads: string[] = [];
  secretWrites: Array<{ name: string; removed: string[] }> = [];
  secretDeletes: string[] = [];
  secretWriteError: Error | null = null;
  appliedDeployments: Array<Record<string, any>> = [];
  deletedPods: string[] = [];
  failServiceNodePorts = new Set<number>();
  podState: 'ready' | 'fatal' | 'pending' = 'ready';
  observeGeneration = true;
  extraPods: K8sPod[] = [];
  private suppressedPodLists = 0;

  async applyDeployment(manifest: Record<string, unknown>): Promise<void> {
    this.appliedDeployments.push(manifest as Record<string, any>);
    const metadata = manifest.metadata as K8sDeployment['metadata'];
    const previous = this.deployments.get(metadata.name);
    const generation = (previous?.metadata.generation ?? 0) + 1;
    const replicas = Number((manifest.spec as { replicas?: number })?.replicas ?? 0);
    this.deployments.set(metadata.name, {
      metadata: {
        name: metadata.name,
        labels: { ...previous?.metadata.labels, ...metadata.labels },
        generation,
      },
      spec: { replicas },
      status: {
        availableReplicas: replicas > 0 ? 1 : 0,
        observedGeneration: this.observeGeneration ? generation : generation - 1,
      },
    });
  }

  async applyService(manifest: Record<string, unknown>): Promise<void> {
    const metadata = manifest.metadata as { name: string };
    const nodePort = (manifest.spec as { ports: Array<{ nodePort: number }> }).ports[0].nodePort;
    if (this.failServiceNodePorts.has(nodePort)) {
      throw new K8sApiError(422, 'Service is invalid: spec.ports[0].nodePort: already allocated');
    }
    this.services.set(metadata.name, manifest as unknown as K8sService);
  }

  async applySecret(manifest: Record<string, unknown>, removed: string[] = []): Promise<void> {
    const metadata = manifest.metadata as { name: string };
    this.secretWrites.push({ name: metadata.name, removed });
    if (this.secretWriteError) throw this.secretWriteError;
    const stringData = (manifest.stringData as Record<string, string>) ?? {};
    const dataField = (manifest.data as Record<string, string>) ?? {};
    // Match Kubernetes merge-patch semantics so omitted deletion keys cannot pass tests.
    const data = { ...this.secrets.get(metadata.name)?.data };
    for (const key of removed) delete data[key];
    for (const [key, value] of Object.entries(stringData)) data[key] = Buffer.from(value, 'utf8').toString('base64');
    for (const [key, value] of Object.entries(dataField)) data[key] = value;
    this.secrets.set(metadata.name, { data });
  }

  secretError: Error | null = null;

  async getSecret(name: string) {
    this.secretReads.push(name);
    if (this.secretError) throw this.secretError;
    return this.secrets.get(name) ?? null;
  }

  async getDeployment(name: string) {
    return this.deployments.get(name) ?? null;
  }

  async getService(name: string) {
    return this.services.get(name) ?? null;
  }

  async listDeployments(labelSelector: string): Promise<K8sDeploymentListItem[]> {
    const items = [...this.deployments.values()].map(deployment => ({
      metadata: { name: deployment.metadata.name, labels: { ...deployment.metadata.labels } },
    }));
    return items.filter(item => labelSelector.split(',').every(selector => {
      const [key, value] = selector.split('=');
      return item.metadata.labels?.[key] === value;
    }));
  }

  async deleteDeployment(name: string) {
    this.deployments.delete(name);
  }

  async deleteService(name: string) {
    this.services.delete(name);
  }

  async deleteSecret(name: string) {
    this.secretDeletes.push(name);
    this.secrets.delete(name);
  }

  async listPods(labelSelector: string): Promise<K8sPod[]> {
    if (this.suppressedPodLists > 0) {
      this.suppressedPodLists--;
      return [];
    }
    const pods: K8sPod[] = [...this.deployments.values()]
      .filter(deployment => (deployment.spec?.replicas ?? 0) > 0)
      .map(deployment => ({
        metadata: { name: 'app-pod', labels: { ...deployment.metadata.labels } },
        status: {
          containerStatuses: [{
            ready: this.podState === 'ready',
            ...(this.podState === 'fatal' ? {
              state: { waiting: { reason: 'ImagePullBackOff', message: 'pull access denied' } },
            } : {}),
          }],
        },
      }));
    return [...pods, ...this.extraPods].filter(pod => labelSelector.split(',').every(selector => {
      const [key, value] = selector.split('=');
      return pod.metadata.labels?.[key] === value;
    }));
  }

  async deletePod(name: string): Promise<void> {
    this.deletedPods.push(name);
    this.suppressedPodLists = 1;
  }

  async podLogStream(): Promise<IncomingMessage> {
    return Readable.from(['hello\n', 'world\n']) as unknown as IncomingMessage;
  }

  async podFailureMessages(): Promise<string[]> {
    return ['Backoff: pull access denied'];
  }

  async listNodeMetrics(): Promise<import('./k8s-client.js').K8sNodeInfo[]> {
    return [
      {
        name: 'node-1',
        internalIp: '10.1.1.1',
        allocatableCpu: '2000m',
        allocatableMemory: '4Gi',
        usageCpu: '500m',
        usageMemory: '1Gi',
      },
      {
        name: 'node-2',
        internalIp: '10.1.1.2',
        allocatableCpu: '2000m',
        allocatableMemory: '4Gi',
        usageCpu: '300m',
        usageMemory: '512Mi',
      },
    ];
  }

  pvcs = new Map<string, { metadata: { name: string }; status?: { phase?: string } }>();
  pvcReads: string[] = [];
  pvcDeletes: string[] = [];
  pvcBindDelayMs = 0;

  async applyPvc(manifest: Record<string, unknown>): Promise<void> {
    const metadata = manifest.metadata as { name: string };
    this.pvcs.set(metadata.name, {
      metadata: { name: metadata.name },
      status: { phase: this.pvcBindDelayMs > 0 ? 'Pending' : 'Bound' },
    });
  }

  async getPvc(name: string) {
    this.pvcReads.push(name);
    return this.pvcs.get(name) ?? null;
  }

  async deletePvc(name: string): Promise<void> {
    this.pvcDeletes.push(name);
    this.pvcs.delete(name);
  }
}

describe('backend hosting', () => {
  const original = {
    enabled: config.backend.enabled,
    nodeIps: [...config.backend.nodeIps],
    registryPrefixes: [...config.backend.registryPrefixes],
    nodePort: { ...config.backend.nodePort },
    deployTimeoutMs: config.backend.deployTimeoutMs,
    pollIntervalMs: config.backend.pollIntervalMs,
    credentialKey: config.backend.build.credentialKey,
    registryUsername: config.backend.build.registryUsername,
    registryPassword: config.backend.build.registryPassword,
  };

  let fakeApi: FakeK8sApi;
  let fakeRouter: FakeNginxRouter;
  let adminCookie: string;
  let userCookie: string;
  let adminId: number;
  let userId: number;

  beforeAll(() => {
    config.backend.enabled = true;
    config.backend.nodeIps = ['10.1.1.1', '10.1.1.2'];
    config.backend.registryPrefixes = ['registry.example.com'];
    config.backend.nodePort = { min: 30000, max: 30003 };
    config.backend.deployTimeoutMs = 500;
    config.backend.pollIntervalMs = 5;
    config.backend.build.credentialKey = 'a'.repeat(64);
    config.backend.build.registryUsername = 'acr-push';
    config.backend.build.registryPassword = 'acr-secret';
  });

  afterAll(() => {
    config.backend.enabled = original.enabled;
    config.backend.nodeIps = original.nodeIps;
    config.backend.registryPrefixes = original.registryPrefixes;
    config.backend.nodePort = original.nodePort;
    config.backend.deployTimeoutMs = original.deployTimeoutMs;
    config.backend.pollIntervalMs = original.pollIntervalMs;
    config.backend.build.credentialKey = original.credentialKey;
    config.backend.build.registryUsername = original.registryUsername;
    config.backend.build.registryPassword = original.registryPassword;
  });

  beforeEach(async () => {
    db.exec('DELETE FROM deployments');
    db.exec('DELETE FROM apps');
    db.exec('DELETE FROM users');

    fakeApi = new FakeK8sApi();
    fakeRouter = new FakeNginxRouter();
    setK8sApiForTests(fakeApi);
    setNginxRouterForTests(fakeRouter);
    resetRouterSyncStateForTests();

    const adminReg = await request(app)
      .post('/api/auth/register')
      .send({ email: 'backend-admin@example.com', password: 'password123' });
    adminCookie = adminReg.headers['set-cookie'][0];
    adminId = adminReg.body.user.id;
    db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(adminId);

    const userReg = await request(app)
      .post('/api/auth/register')
      .send({ email: 'backend-user@example.com', password: 'password123' });
    userCookie = userReg.headers['set-cookie'][0];
    userId = userReg.body.user.id;
  });

  afterEach(async () => {
    fakeRouter.release?.();
    await waitForBuildQueue();
    await waitForBackendOperations();
    vi.restoreAllMocks();
    resetRouterSyncStateForTests();
    setK8sApiForTests(null);
    setNginxRouterForTests(null);
    db.exec('DELETE FROM deployments');
    db.exec('DELETE FROM apps');
    db.exec('DELETE FROM users');
  });

  function secretName(appId: number): string {
    return backendEnvSecretName(requireBackendApp(appId));
  }

  async function createBackendApp(slug = 'api-app'): Promise<number> {
    const response = await request(app)
      .post('/api/apps')
      .set('Cookie', userCookie)
      .send({
        slug,
        title: 'API App',
        kind: 'backend',
        runtimeConfig: { port: 8080, healthPath: '/healthz' },
        tier: 'small',
      });
    expect(response.status).toBe(201);
    return response.body.app.id;
  }

  async function deploy(slug: string, ref = image) {
    const response = await request(app)
      .post(`/api/apps/${slug}/deployments`)
      .set('Cookie', userCookie)
      .send({ image: ref });
    expect(response.status).toBe(202);
    await waitForBackendOperations();
    return response;
  }

  async function saveProject(slug: string, body: Record<string, unknown>) {
    return request(app)
      .patch(`/api/apps/${slug}/project-config`)
      .set('Cookie', userCookie)
      .send(body);
  }

  const gitUrl = 'https://git.example.com/team/api.git';

  function status(slug = 'api-app') {
    return request(app).get(`/api/apps/${slug}/status`).set('Cookie', userCookie);
  }

  function preview(mode = 'build') {
    return request(app).get(`/api/apps/api-app/publish-preview?mode=${mode}`).set('Cookie', userCookie);
  }

  function databaseChanges() {
    return (db.prepare('SELECT total_changes() AS count').get() as { count: number }).count;
  }

  function spyOnK8sWrites() {
    return (['applyDeployment', 'applyService', 'applySecret', 'deleteDeployment',
      'deleteService', 'deleteSecret', 'deletePod'] as const).map(method => vi.spyOn(fakeApi, method));
  }

  describe('publish preview', () => {
    it('requires authentication and ownership', async () => {
      await createBackendApp();
      expect((await request(app).get('/api/apps/api-app/publish-preview')).status).toBe(401);
      expect((await request(app).get('/api/apps/api-app/publish-preview').set('Cookie', adminCookie)).status).toBe(403);
      expect((await preview()).status).toBe(200);
      expect((await request(app).get('/api/apps/missing/publish-preview').set('Cookie', userCookie)).status).toBe(404);
      expect((await preview('invalid')).status).toBe(400);
    });

    it.each([
      ['https://private-user:private-pass@git.example.com/team/api.git?token=query-secret#fragment-secret', gitUrl],
      ['ssh://private-user@git.example.com/team/api.git?token=query-secret#fragment-secret', 'ssh://git.example.com/team/api.git'],
      ['git@git.example.com:team/api.git?token=query-secret#fragment-secret', 'git.example.com:team/api.git'],
    ])('redacts source %s and exposes only env keys without writes', async (source, sanitized) => {
      const appId = await createBackendApp();
      expect((await saveProject('api-app', { gitUrl: source, env: { Z_KEY: 'env-secret', A_KEY: 'another-secret' } })).status).toBe(200);
      const writes = spyOnK8sWrites();
      const changes = databaseChanges();
      const response = await preview();
      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body.preview).toMatchObject({
        app: { id: appId, slug: 'api-app' }, mode: 'build', configRevision: 1,
        source: { gitUrl: sanitized, gitBranch: 'main', dockerfilePath: 'Dockerfile' },
        envKeys: ['A_KEY', 'Z_KEY'], canPublish: true, blockers: [],
        runtime: { port: 8080, healthPath: '/healthz', tier: 'small', cpu: '250m', memory: '256Mi' },
        target: { deploymentName: `api-app-${appId}`, serviceName: `api-app-${appId}-svc`, currentNodePort: null },
      });
      expect(response.body.preview).not.toHaveProperty('env');
      for (const secret of ['private-user', 'private-pass', 'query-secret', 'fragment-secret', 'env-secret', 'another-secret']) {
        expect(response.text).not.toContain(secret);
      }
      expect(databaseChanges()).toBe(changes);
      writes.forEach(write => expect(write).not.toHaveBeenCalled());
      expect(fakeRouter.snapshots).toEqual([]);
    });

    it('reports build blockers and env read failure without leaking diagnostics', async () => {
      await createBackendApp();
      const buildPreview = await preview();
      expect(buildPreview.body.preview.canPublish).toBe(false);
      expect(buildPreview.body.preview.blockers).toContain('Complete the project configuration before publishing.');
      const manual = await preview('manual');
      expect(manual.body.preview).toMatchObject({ canPublish: true, source: { gitUrl: '', gitBranch: '', dockerfilePath: '' } });
      fakeApi.secretError = new Error('credential=do-not-expose');
      const unavailable = await preview('manual');
      expect(unavailable.status).toBe(200);
      expect(unavailable.body.preview.canPublish).toBe(false);
      expect(unavailable.body.preview.envKeys).toEqual([]);
      expect(unavailable.text).not.toContain('do-not-expose');
    });

    it('increments saved revisions and rejects stale build and manual confirmations without writes', async () => {
      await createBackendApp();
      expect((await preview()).body.preview.configRevision).toBe(0);
      expect((await saveProject('api-app', { gitUrl })).status).toBe(200);
      const revision = (await preview()).body.preview.configRevision;
      expect(revision).toBe(1);
      expect((await saveProject('api-app', { gitUrl, env: { KEY: 'new-value' } })).status).toBe(200);
      expect((await preview()).body.preview.configRevision).toBe(2);
      const changes = databaseChanges();
      const writes = spyOnK8sWrites();
      for (const endpoint of ['builds', 'deployments']) {
        const response = await request(app).post(`/api/apps/api-app/${endpoint}`)
          .set('Cookie', userCookie).send({ image, expectedConfigRevision: revision });
        expect(response.status).toBe(409);
        expect(response.body.error).toMatch(/configuration changed/i);
      }
      expect(databaseChanges()).toBe(changes);
      writes.forEach(write => expect(write).not.toHaveBeenCalled());
      const accepted = await request(app).post('/api/apps/api-app/deployments')
        .set('Cookie', userCookie).send({ image, expectedConfigRevision: 2 });
      expect(accepted.status).toBe(202);
      expect(accepted.body.runId).toEqual(expect.any(String));
      await waitForBackendOperations();
      expect((await status()).body.status.publishProgress).toMatchObject({
        runId: accepted.body.runId, configRevision: 2, mode: 'manual', status: 'succeeded',
      });
    });

    it('rejects a preview whose configuration changes while env keys are read', async () => {
      const appId = await createBackendApp();
      vi.spyOn(fakeApi, 'getSecret').mockImplementationOnce(async () => {
        db.prepare('UPDATE apps SET project_config_revision = project_config_revision + 1 WHERE id = ?').run(appId);
        return null;
      });
      const response = await preview();
      expect(response.status).toBe(409);
      expect(response.body.error).toMatch(/configuration changed/i);
    });
  });

  describe('persistent environment ownership', () => {
    async function project(slug = 'api-app') {
      return request(app).get(`/api/apps/${slug}/project-config`).set('Cookie', userCookie);
    }

    function makeLegacy(appId: number) {
      db.prepare('UPDATE apps SET app_identity = NULL, env_confirmed = 0 WHERE id = ?').run(appId);
      migrateBackendAppIdentities();
      const oldName = `env-app-${appId}`;
      fakeApi.secrets.set(oldName, { data: { FOREIGN_KEY: Buffer.from('foreign-secret').toString('base64') } });
      return oldName;
    }

    it('initializes independent empty env and isolates A/B reads, previews, writes, deploys and deletion', async () => {
      const a = await createBackendApp();
      const b = await createBackendApp('other-app');
      const aName = secretName(a);
      const bName = secretName(b);
      expect(aName).not.toBe(bName);
      expect(requireBackendApp(a).env_confirmed).toBe(1);
      expect(fakeApi.secrets.get(aName)).toEqual({ data: {} });
      expect(fakeApi.secrets.get(bName)).toEqual({ data: {} });
      expect((await project('other-app')).body.config).toMatchObject({ env: {}, envNeedsConfirmation: false, envSecretName: bName });
      const oldNames = [a, b].map(id => `env-app-${id}`);
      for (const name of oldNames) fakeApi.secrets.set(name, { data: { FOREIGN: 'Zm9yZWlnbg==' } });
      expect((await saveProject('api-app', { gitUrl, env: { ONLY_A: 'a-value' } })).status).toBe(200);
      expect((await saveProject('other-app', { gitUrl, env: { ONLY_B: 'b-value' } })).status).toBe(200);
      expect((await project()).body.config.env).toEqual({ ONLY_A: 'a-value' });
      expect((await project('other-app')).body.config.env).toEqual({ ONLY_B: 'b-value' });
      const p = (await preview('manual')).body.preview;
      expect(p).toMatchObject({ app: { appIdentity: requireBackendApp(a).app_identity }, envKeys: ['ONLY_A'], envSecretName: aName, envNeedsConfirmation: false });
      const bPreview = await request(app).get('/api/apps/other-app/publish-preview?mode=manual').set('Cookie', userCookie);
      expect(bPreview.body.preview.envKeys).toEqual(['ONLY_B']);
      const listing = await request(app).get('/api/apps').set('Cookie', userCookie);
      expect(listing.body.apps.find((item: any) => item.id === b).appIdentity).toBe(requireBackendApp(b).app_identity);
      for (const [slug, id, name] of [['api-app', a, aName], ['other-app', b, bName]] as const) {
        const deployed = await deploy(slug);
        const row = db.prepare('SELECT config_snapshot FROM deployments WHERE id = ?').get(deployed.body.deployment.id) as any;
        expect(JSON.parse(row.config_snapshot).envSecretName).toBe(name);
        expect(fakeApi.appliedDeployments.at(-1)?.spec.template.spec.containers[0].envFrom).toEqual([{ secretRef: { name } }]);
        expect(secretName(id)).toBe(name);
      }
      const applied = fakeApi.appliedDeployments.length;
      expect((await saveProject('api-app', { gitUrl, env: {} })).status).toBe(200);
      expect(fakeApi.appliedDeployments).toHaveLength(applied);
      expect((await project('other-app')).body.config.env).toEqual({ ONLY_B: 'b-value' });
      expect((await request(app).delete('/api/apps/api-app').set('Cookie', userCookie)).status).toBe(202);
      await waitForBackendOperations();
      expect(fakeApi.secretDeletes).toEqual([aName]);
      expect(fakeApi.secrets.has(bName)).toBe(true);
      const touched = [...fakeApi.secretReads, ...fakeApi.secretWrites.map(item => item.name), ...fakeApi.secretDeletes];
      for (const name of oldNames) {
        expect(touched).not.toContain(name);
        expect(fakeApi.secrets.get(name)).toEqual({ data: { FOREIGN: 'Zm9yZWlnbg==' } });
      }
    });

    it('keeps status and list database-only even when Kubernetes is unavailable', async () => {
      const id = await createBackendApp();
      const methods = ['getSecret', 'getDeployment', 'getService', 'listPods'] as const;
      const reads = methods.map(method => vi.spyOn(fakeApi, method).mockRejectedValue(new Error('Kubernetes unavailable')));
      const writes = spyOnK8sWrites();
      const changes = databaseChanges();
      expect((await status()).status).toBe(200);
      const listed = await request(app).get('/api/apps').set('Cookie', userCookie);
      expect(listed.status).toBe(200);
      expect(listed.body.apps[0]).toMatchObject({ id, appIdentity: requireBackendApp(id).app_identity });
      [...reads, ...writes].forEach(call => expect(call).not.toHaveBeenCalled());
      expect(databaseChanges()).toBe(changes);
    });

    it('blocks concurrent changes while initializing a new app environment', async () => {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const applySecret = fakeApi.applySecret.bind(fakeApi);
      const initializing = vi.spyOn(fakeApi, 'applySecret').mockImplementationOnce(async (manifest, removed) => {
        await held;
        await applySecret(manifest, removed);
      });
      const creation = request(app).post('/api/apps').set('Cookie', userCookie)
        .send({ slug: 'api-app', title: 'API', kind: 'backend' }).then(response => response);
      try {
        await vi.waitFor(() => expect(initializing).toHaveBeenCalledTimes(1));
        expect((await saveProject('api-app', { gitUrl, env: { KEY: 'concurrent' } })).status).toBe(409);
        expect((await request(app).post('/api/apps/api-app/deployments').set('Cookie', userCookie)
          .send({ image })).status).toBe(409);
        // Deletion is a terminal operation and takes priority over an in-flight
        // create: it is accepted (202) and runs once the lock is released, so it
        // is verified separately from the blocked config/deploy operations above.
        expect(fakeApi.secretWrites).toHaveLength(0);
      } finally {
        release();
        await creation;
      }
      expect((await creation).status).toBe(201);
      expect((await project()).body.config.env).toEqual({});
      expect(fakeApi.secretWrites).toHaveLength(1);
    });

    it('does not leave a confirmed app when independent empty Secret initialization fails', async () => {
      fakeApi.secretWriteError = new Error('private-cluster-diagnostic');
      const response = await request(app).post('/api/apps').set('Cookie', userCookie)
        .send({ slug: 'api-app', title: 'API', kind: 'backend' });
      expect(response.status).toBe(503);
      expect(response.text).not.toContain('private-cluster-diagnostic');
      expect(db.prepare("SELECT id FROM apps WHERE slug = 'api-app'").get()).toBeUndefined();
      expect(fakeApi.secretWrites).toHaveLength(1);
      expect(fakeApi.secretWrites[0].name).toMatch(/^env-app-[a-f0-9-]{36}$/);
      expect(fakeApi.secretReads).toEqual([]);
      expect(fakeApi.secretDeletes).toEqual([]);
    });

    it('migrates separate databases with the same numeric id to different persistent UUIDs, without Secret access', async () => {
      const databases = [new Database(':memory:'), new Database(':memory:')];
      try {
        const identities = databases.map(database => {
          database.exec(`CREATE TABLE apps (id INTEGER PRIMARY KEY, kind TEXT, app_identity TEXT, env_confirmed INTEGER NOT NULL DEFAULT 0);
            INSERT INTO apps (id, kind) VALUES (7, 'backend'), (8, 'static');`);
          migrateBackendAppIdentities(database);
          const first = database.prepare('SELECT * FROM apps WHERE id = 7').get() as any;
          expect(first).toMatchObject({ id: 7, env_confirmed: 0, app_identity: expect.stringMatching(/^[a-f0-9-]{36}$/) });
          migrateBackendAppIdentities(database);
          expect(database.prepare('SELECT * FROM apps WHERE id = 7').get()).toEqual(first);
          database.prepare('UPDATE apps SET env_confirmed = 1 WHERE id = 7').run();
          migrateBackendAppIdentities(database);
          expect(database.prepare('SELECT env_confirmed FROM apps WHERE id = 7').get()).toEqual({ env_confirmed: 1 });
          expect(database.prepare('SELECT app_identity FROM apps WHERE id = 8').get()).toEqual({ app_identity: null });
          return first.app_identity as string;
        });
        expect(new Set(identities).size).toBe(2);
        expect(fakeApi.secretReads).toEqual([]);
        expect(fakeApi.secretWrites).toEqual([]);
        expect(fakeApi.secretDeletes).toEqual([]);
        const id = await createBackendApp();
        const rows = identities.map(app_identity => ({ ...requireBackendApp(id), id: 7, app_identity }));
        await writeBackendEnv(rows[0], { DB_A: 'a' });
        await writeBackendEnv(rows[1], { DB_B: 'b' });
        expect(await readBackendSecret(rows[0])).toEqual({ data: { DB_A: 'YQ==' } });
        expect(await readBackendSecret(rows[1])).toEqual({ data: { DB_B: 'Yg==' } });
        expect(fakeApi.secretReads).not.toContain('env-app-7');
        expect(fakeApi.secretWrites.map(item => item.name)).not.toContain('env-app-7');
      } finally {
        databases.forEach(database => database.close());
      }
    });

    it('blocks legacy publishing and all saves without explicit env plus boolean confirmation, without writes', async () => {
      const id = await createBackendApp();
      const oldName = makeLegacy(id);
      const oldSecret = structuredClone(fakeApi.secrets.get(oldName));
      const writes = spyOnK8sWrites();
      const reads = fakeApi.secretReads.length;
      const before = requireBackendApp(id);
      const view = await project();
      expect(view.status).toBe(200);
      expect(view.body.config).toMatchObject({ env: {}, envNeedsConfirmation: true, envSecretName: secretName(id) });
      const p = await preview('manual');
      expect(p.body.preview).toMatchObject({ envNeedsConfirmation: true, envKeys: [], canPublish: false });
      expect(p.body.preview.blockers.join(' ')).toMatch(/Confirm environment/);
      expect(fakeApi.secretReads).toHaveLength(reads);
      for (const input of [{}, { env: {} }, { env: { KEY: 'x' } }, { env: {}, envConfirmation: false },
        { env: {}, envConfirmation: 'true' }, { envConfirmation: true }, { env: null, envConfirmation: true },
        { env: [], envConfirmation: true }]) {
        expect((await saveProject('api-app', { gitUrl, ...input })).status).toBe(409);
      }
      for (const endpoint of ['builds', 'deployments', 'rollback']) {
        const response = await request(app).post(`/api/apps/api-app/${endpoint}`).set('Cookie', userCookie)
          .send({ image, deploymentNumber: 1 });
        expect(response.status).toBe(409);
      }
      expect(() => beginPublish(id, 'manual')).toThrow(BackendError);
      expect(() => requestDeploy(id, { image, createdBy: userId })).toThrow(BackendError);
      expect(() => requestRollback(id, 1, userId)).toThrow(BackendError);
      expect(requireBackendApp(id)).toEqual(before);
      expect(fakeApi.secretReads).toHaveLength(reads);
      writes.forEach(write => expect(write).not.toHaveBeenCalled());
      expect(fakeApi.secrets.get(oldName)).toEqual(oldSecret);
    });

    it.each([{}, { KEY: 'confirmed-value' }])('confirms legacy env only after successful independent Secret write (%j)', async env => {
      const id = await createBackendApp();
      const oldName = makeLegacy(id);
      const before = requireBackendApp(id);
      fakeApi.secretWriteError = new Error('credential=hidden-write-error');
      const failed = await saveProject('api-app', { gitUrl, env, envConfirmation: true });
      expect(failed.status).toBe(503);
      expect(failed.text).not.toContain('hidden-write-error');
      expect(requireBackendApp(id)).toEqual(before);
      fakeApi.secretWriteError = null;
      const saved = await saveProject('api-app', { gitUrl, env, envConfirmation: true });
      expect(saved.status).toBe(200);
      expect(saved.body.config).toMatchObject({ env, envNeedsConfirmation: false, envSecretName: secretName(id) });
      expect(requireBackendApp(id)).toMatchObject({ app_identity: before.app_identity, env_confirmed: 1, project_config_revision: 1 });
      expect(fakeApi.secrets.has(secretName(id))).toBe(true);
      expect(fakeApi.appliedDeployments).toEqual([]);
      expect((await preview('manual')).body.preview.canPublish).toBe(true);
      await deploy('api-app');
      expect(fakeApi.appliedDeployments.at(-1)?.spec.template.spec.containers[0].envFrom).toEqual([{ secretRef: { name: secretName(id) } }]);
      expect((await request(app).delete('/api/apps/api-app').set('Cookie', userCookie)).status).toBe(202);
      await waitForBackendOperations();
      expect([...fakeApi.secretReads, ...fakeApi.secretWrites.map(item => item.name), ...fakeApi.secretDeletes]).not.toContain(oldName);
      expect(fakeApi.secrets.get(oldName)?.data?.FOREIGN_KEY).toBe(Buffer.from('foreign-secret').toString('base64'));
    });

    it('returns safe 503 on reads or replacement reads failing and never clears existing env or updates DB', async () => {
      const id = await createBackendApp();
      await saveProject('api-app', { gitUrl, env: { KEY: 'keep-me' } });
      const row = requireBackendApp(id);
      const secret = structuredClone(fakeApi.secrets.get(secretName(id)));
      const writes = spyOnK8sWrites();
      fakeApi.secretError = new Error('credential=hidden-read-error');
      const read = await project();
      expect(read.status).toBe(503);
      expect(read.body).not.toHaveProperty('config');
      expect(read.text).not.toContain('hidden-read-error');
      const save = await saveProject('api-app', { gitUrl, port: 9090, env: {} });
      expect(save.status).toBe(503);
      expect(save.text).not.toContain('hidden-read-error');
      expect(requireBackendApp(id)).toEqual(row);
      expect(fakeApi.secrets.get(secretName(id))).toEqual(secret);
      writes.forEach(write => expect(write).not.toHaveBeenCalled());
      fakeApi.secretError = null;
      expect((await project()).body.config.env).toEqual({ KEY: 'keep-me' });
    });

    it.each(['legacy', 'foreign'])('requires explicit publication for %s snapshots before start, restart, rollback or reapply', async type => {
      const id = await createBackendApp();
      await deploy('api-app');
      const active = requireBackendApp(id).active_deployment_id!;
      const snapshot = { port: 8080, healthPath: '/healthz', tier: 'small',
        ...(type === 'foreign' ? { envSecretName: envSecretName(randomUUID()) } : {}) };
      db.prepare('UPDATE deployments SET config_snapshot = ? WHERE id = ?').run(JSON.stringify(snapshot), active);
      const oldName = `env-app-${id}`;
      fakeApi.secrets.set(oldName, { data: { OLD: 'b2xk' } });
      const running = structuredClone(fakeApi.deployments.get(`api-app-${id}`));
      const reads = fakeApi.secretReads.length;
      const writes = spyOnK8sWrites();
      await reconcileBackendApps();
      expect(fakeApi.deployments.get(`api-app-${id}`)).toEqual(running);
      for (const endpoint of ['start', 'restart', 'rollback']) {
        expect((await request(app).post(`/api/apps/api-app/${endpoint}`).set('Cookie', userCookie)
          .send({ deploymentNumber: 1 })).status).toBe(409);
      }
      await expect(reapplyActiveDeployment(id)).rejects.toMatchObject({ status: 409 });
      fakeApi.deployments.delete(`api-app-${id}`);
      await reconcileBackendApps();
      expect(fakeApi.deployments.has(`api-app-${id}`)).toBe(false);
      expect(fakeApi.secretReads).toHaveLength(reads);
      writes.forEach(write => expect(write).not.toHaveBeenCalled());
      await deploy('api-app', secondImage);
      expect(fakeApi.appliedDeployments.at(-1)?.spec.template.spec.containers[0].envFrom).toEqual([{ secretRef: { name: secretName(id) } }]);
      expect(fakeApi.secretReads).not.toContain(oldName);
    });

    it('does not adopt a pending legacy deployment or recreate a missing confirmed Secret', async () => {
      const id = await createBackendApp();
      const deployed = await deploy('api-app');
      const deploymentId = deployed.body.deployment.id;
      const snapshot = db.prepare('SELECT config_snapshot FROM deployments WHERE id = ?').get(deploymentId) as any;
      db.prepare("UPDATE deployments SET status = 'deploying', config_snapshot = ? WHERE id = ?")
        .run(JSON.stringify({ port: 8080, healthPath: '/healthz', tier: 'small' }), deploymentId);
      const writes = spyOnK8sWrites();
      await reconcileBackendApps();
      expect(db.prepare('SELECT status FROM deployments WHERE id = ?').get(deploymentId)).toEqual({ status: 'failed' });
      writes.forEach(write => expect(write).not.toHaveBeenCalled());
      db.prepare("UPDATE deployments SET status = 'ready', config_snapshot = ? WHERE id = ?").run(snapshot.config_snapshot, deploymentId);
      fakeApi.secrets.delete(secretName(id));
      const read = await project();
      expect(read.status).toBe(503);
      await expect(reapplyActiveDeployment(id)).rejects.toMatchObject({ status: 503 });
      writes.forEach(write => expect(write).not.toHaveBeenCalled());
      expect(fakeApi.secrets.has(secretName(id))).toBe(false);
    });

    it('preserves envSecretName during recovery of a confirmed deployment', async () => {
      const id = await createBackendApp();
      await saveProject('api-app', { gitUrl, env: { KEY: 'preserved' } });
      await deploy('api-app');
      const name = secretName(id);
      fakeApi.deployments.delete(`api-app-${id}`);
      const secretWrites = fakeApi.secretWrites.length;
      await reapplyActiveDeployment(id);
      expect(fakeApi.appliedDeployments.at(-1)?.spec.template.spec.containers[0].envFrom).toEqual([{ secretRef: { name } }]);
      // reapply must not rewrite the env secret (imagePullSecret writes are expected and excluded).
      expect(fakeApi.secretWrites.slice(secretWrites).filter(write => write.name === name)).toEqual([]);
      expect((await project()).body.config.env).toEqual({ KEY: 'preserved' });
    });
  });

  describe('image validation', () => {
    it('accepts immutable references from allowlisted registries', () => {
      expect(parseImageRef(image, ['registry.example.com'])).toEqual({
        ok: true,
        ref: image,
        digest: `sha256:${digest}`,
      });
    });

    it('rejects mutable tags and unlisted repositories', () => {
      expect(parseImageRef('registry.example.com/team/api:latest', ['registry.example.com']).ok).toBe(false);
      expect(parseImageRef(`other.example.com/team/api@sha256:${digest}`, ['registry.example.com']).ok).toBe(false);
      expect(parseImageRef(`registry.example.com/team/api@sha256:${'A'.repeat(64)}`, ['registry.example.com']).ok).toBe(false);
    });
  });

  describe('runtime and env validation', () => {
    it('validates ports, health paths, and tiers', () => {
      expect(validateRuntimeInput({ port: 8080, healthPath: '/healthz', tier: 'small' })).toEqual({
        port: 8080,
        healthPath: '/healthz',
        tier: 'small',
      });
      expect(() => validateRuntimeInput({ port: 80, healthPath: '/', tier: 'small' })).toThrow(BackendError);
      expect(() => validateRuntimeInput({ port: 8080, healthPath: 'health', tier: 'small' })).toThrow(BackendError);
      expect(() => validateRuntimeInput({ port: 8080, healthPath: '/', tier: 'huge' })).toThrow(BackendError);
    });

    it('rejects reserved, malformed, and oversized environment variables', () => {
      expect(validateEnvInput({ API_KEY: 'secret' })).toEqual({ API_KEY: 'secret' });
      expect(() => validateEnvInput({ PORT: '9000' })).toThrow(BackendError);
      expect(() => validateEnvInput({ 'bad-name': 'x' })).toThrow(BackendError);
      expect(() => validateEnvInput({ DEPLOYPAGES_TOKEN: 'x' })).toThrow(BackendError);
      expect(() => validateEnvInput({ A: 1 })).toThrow(BackendError);
      expect(() =>
        validateEnvInput(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`K${i}`, 'v']))),
      ).toThrow(BackendError);
    });
  });

  describe('manifests', () => {
    it('builds a stateless Recreate deployment with secret env and tier resources', () => {
      const manifest = deploymentManifest({
        appId: 7,
        slug: 'test-app',
        deploymentId: 12,
        envSecretName: envSecretName('11111111-1111-4111-8111-111111111111'),
        imageRef: image,
        runtime: { port: 8080, healthPath: '/healthz', tier: 'medium' },
        replicas: 1,
      }) as any;
      const container = manifest.spec.template.spec.containers[0];

      expect(manifest.spec.strategy.type).toBe('Recreate');
      expect(container.image).toBe(image);
      expect(container.envFrom).toEqual([{ secretRef: { name: 'env-app-11111111-1111-4111-8111-111111111111' } }]);
      expect(container.env).toEqual([
        { name: 'PORT', value: '8080' },
        { name: 'HOME', value: '/tmp' },
      ]);
      expect(container.resources.limits).toEqual({ cpu: '500m', memory: '512Mi' });
      expect(manifest.spec.template.spec.volumes).toEqual([
        { name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '64Mi' } },
      ]);
      expect(manifest.spec.template.spec.securityContext.seccompProfile).toEqual({ type: 'RuntimeDefault' });
      expect(manifest.spec.template.spec.imagePullSecrets).toEqual([{ name: 'deploypages-registry' }]);
    });

    it('provisions a dockerconfigjson imagePullSecret from registry credentials', () => {
      const manifest = imagePullSecretManifest({ name: 'deploypages-registry', username: 'acr-push', password: 'acr-secret' }) as any;
      expect(manifest.kind).toBe('Secret');
      expect(manifest.type).toBe('kubernetes.io/dockerconfigjson');
      expect(manifest.metadata.name).toBe('deploypages-registry');
      const config = JSON.parse(Buffer.from(manifest.data['.dockerconfigjson'], 'base64').toString('utf8'));
      expect(config.auths['registry.example.com']).toMatchObject({ username: 'acr-push', password: 'acr-secret' });
    });
  });

  describe('NodePort allocation', () => {
    it('skips ports already assigned to apps', () => {
      db.prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)').run('np@example.com', 'x');
      const owner = (db.prepare('SELECT id FROM users WHERE email = ?').get('np@example.com') as any).id;
      db.prepare('INSERT INTO apps (user_id, slug, title, node_port) VALUES (?, ?, ?, ?)').run(
        owner,
        'np-app',
        'NP',
        30000,
      );

      expect(usedNodePorts().has(30000)).toBe(true);
      expect(isNodePortFree(30000)).toBe(false);
      expect(allocateNodePort()).toBe(30001);
      expect(allocateNodePort([30001])).toBe(30002);
      expect(isNodePortFree(30002, [30002])).toBe(false);
    });
  });

  describe('backend access', () => {
    it('lets any user create backend apps without pilot authorization', async () => {
      const outsider = await request(app)
        .post('/api/auth/register')
        .send({ email: 'outsider@example.com', password: 'password123' });

      const created = await request(app)
        .post('/api/apps')
        .set('Cookie', outsider.headers['set-cookie'][0])
        .send({ slug: 'outsider-app', title: 'Allowed', kind: 'backend', runtimeConfig: { port: 8080, healthPath: '/' }, tier: 'small' });
      expect(created.status).toBe(201);
      expect(created.body.app.kind).toBe('backend');

      const summary = await request(app).get('/api/admin/backend').set('Cookie', adminCookie);
      expect(summary.status).toBe(200);
      expect(summary.body).not.toHaveProperty('users');
      expect(summary.body).not.toHaveProperty('failedDeployments');
      expect(summary.body).not.toHaveProperty('apps');
      expect(summary.body).not.toHaveProperty('quota');
    });
  });

  describe('console defaults', () => {
    it('defaults the health path and resource tier when omitted', async () => {
      const response = await request(app)
        .post('/api/apps')
        .set('Cookie', userCookie)
        .send({
          slug: 'defaults-app',
          title: 'Defaults',
          kind: 'backend',
        });

      expect(response.status).toBe(201);
      expect(response.body.app.runtimeConfig).toEqual({
        port: 8080,
        healthPath: '/',
        tier: 'small',
      });
    });
  });

  describe('rename policy', () => {
    it('rejects slug changes but still allows title updates', async () => {
      const appId = await createBackendApp('fixed-slug');

      const renamed = await request(app)
        .patch('/api/apps/fixed-slug')
        .set('Cookie', userCookie)
        .send({ slug: 'new-slug' });
      expect(renamed.status).toBe(409);
      expect(renamed.body.error).toContain('cannot be changed');

      const unchanged = db.prepare('SELECT slug FROM apps WHERE id = ?').get(appId) as any;
      expect(unchanged.slug).toBe('fixed-slug');

      const retitled = await request(app)
        .patch('/api/apps/fixed-slug')
        .set('Cookie', userCookie)
        .send({ title: 'New Title' });
      expect(retitled.status).toBe(200);
      expect(retitled.body.app).toMatchObject({ slug: 'fixed-slug', title: 'New Title' });
    });
  });

  describe('deployment lifecycle', () => {
    it('deploys an image, exposes the app, and keeps env values only in the Secret', async () => {
      const appId = await createBackendApp();
      const saved = await saveProject('api-app', {
        gitUrl,
        env: { API_KEY: 'secret', DATABASE_URL: 'postgres://db' },
      });
      expect(saved.status).toBe(200);
      expect(saved.body.config.env).toEqual({ API_KEY: 'secret', DATABASE_URL: 'postgres://db' });

      const response = await deploy('api-app');
      expect(response.body.deployment.deploymentNumber).toBe(1);

      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;
      expect(appRow.backend_status).toBe('running');
      expect(appRow.desired_state).toBe('running');
      expect(appRow.node_port).toBe(30000);
      expect(appRow.active_deployment_id).toBe(response.body.deployment.id);

      const deployment = db.prepare('SELECT * FROM deployments WHERE id = ?').get(response.body.deployment.id) as any;
      expect(deployment.status).toBe('ready');
      expect(deployment.image_ref).toBe(image);

      const secret = fakeApi.secrets.get(secretName(appId));
      expect(Object.keys(secret?.data ?? {}).sort()).toEqual(['API_KEY', 'DATABASE_URL']);
      expect(Buffer.from(secret!.data!.API_KEY, 'base64').toString('utf8')).toBe('secret');
      expect(fakeApi.services.get(`api-app-${appId}-svc`)).toBeTruthy();
      expect(fakeApi.appliedDeployments.at(-1)?.spec.template.spec.containers[0].image).toBe(image);

      const envResponse = await request(app)
        .get('/api/apps/api-app/env')
        .set('Cookie', userCookie);
      expect(envResponse.status).toBe(200);
      expect(envResponse.body.keys).toEqual(['API_KEY', 'DATABASE_URL']);

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(fakeRouter.snapshots.at(-1)?.routes).toEqual([
        {
          slug: 'api-app',
          appId,
          nodePort: 30000,
          nodeIps: ['10.1.1.1', '10.1.1.2'],
          status: 'running',
        },
      ]);
    });

    it('applies a new container port on the next deployment while keeping the NodePort', async () => {
      const appId = await createBackendApp();
      await deploy('api-app');

      const invalid = await saveProject('api-app', { gitUrl, port: 80 });
      expect(invalid.status).toBe(400);

      const saved = await saveProject('api-app', { gitUrl, port: 9090 });
      expect(saved.status).toBe(200);
      expect(saved.body.config.port).toBe(9090);

      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;
      expect(appRow.node_port).toBe(30000);
      expect(JSON.parse(appRow.runtime_config)).toMatchObject({ port: 9090 });

      await deploy('api-app', secondImage);

      const service = fakeApi.services.get(`api-app-${appId}-svc`) as any;
      expect(service.spec.ports[0]).toMatchObject({ port: 9090, targetPort: 9090, nodePort: 30000 });

      const deployment = fakeApi.appliedDeployments.at(-1) as any;
      const container = deployment.spec.template.spec.containers[0];
      expect(container.ports).toEqual([{ containerPort: 9090 }]);
      expect(container.env).toContainEqual({ name: 'PORT', value: '9090' });
    });

    it('returns 503 instead of a generic error when Kubernetes is not configured', async () => {
      await createBackendApp();
      fakeApi.secretError = new KubeConnectionError(
        'Kubernetes connection is not configured: set K8S_KUBECONFIG or K8S_API_URL',
      );

      const response = await request(app)
        .get('/api/apps/api-app/env')
        .set('Cookie', userCookie);

      expect(response.status).toBe(503);
      expect(response.body.error).toMatch(/Could not read environment configuration/);
      expect(response.body.error).not.toContain('K8S_KUBECONFIG');
    });

    it('marks the deployment failed when the pod crashes', async () => {
      const appId = await createBackendApp();
      fakeApi.podState = 'fatal';

      const response = await deploy('api-app');
      const deployment = db
        .prepare('SELECT * FROM deployments WHERE id = ?')
        .get(response.body.deployment.id) as any;
      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;

      expect(deployment.status).toBe('failed');
      expect(deployment.failure_reason).toContain('ImagePullBackOff');
      expect(appRow.backend_status).toBe('failed');
      expect(appRow.active_deployment_id).toBe(null);
      const progress = getPublishProgress(appId);
      const readyStep = progress?.steps.find(step => step.id === 'ready');
      expect(readyStep?.status).toBe('failed');
      expect(readyStep?.log).toContain('ImagePullBackOff');
    });

    it('supersedes the previous ready deployment on redeploy', async () => {
      const appId = await createBackendApp();
      await deploy('api-app', image);
      const second = await deploy('api-app', secondImage);

      const firstRow = db.prepare('SELECT status FROM deployments WHERE app_id = ? AND deployment_number = 1').get(appId) as any;
      const secondRow = db.prepare('SELECT status FROM deployments WHERE app_id = ? AND deployment_number = 2').get(appId) as any;
      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;

      expect(firstRow.status).toBe('superseded');
      expect(secondRow.status).toBe('ready');
      expect(appRow.active_deployment_id).toBe(second.body.deployment.id);
      expect(fakeApi.appliedDeployments[1].spec.replicas).toBe(0);
    });

    it('reallocates the NodePort when Kubernetes reports a conflict', async () => {
      const appId = await createBackendApp();
      fakeApi.failServiceNodePorts.add(30000);
      await deploy('api-app');

      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;
      const deployment = db.prepare('SELECT * FROM deployments WHERE app_id = ?').get(appId) as any;
      expect(appRow.node_port).toBe(30001);
      expect(deployment.node_port).toBe(30001);
      expect(getPublishProgress(appId)).toMatchObject({
        status: 'succeeded',
        result: { nodePort: 30001, nodeAddresses: ['10.1.1.1:30001', '10.1.1.2:30001'] },
      });
    });

    it('rolls back by appending a new deployment with the old image', async () => {
      const appId = await createBackendApp();
      await deploy('api-app', image);
      const second = await deploy('api-app', secondImage);

      const rollback = await request(app)
        .post('/api/apps/api-app/rollback')
        .set('Cookie', userCookie)
        .send({ deploymentNumber: 1 });
      expect(rollback.status).toBe(202);
      await waitForBackendOperations();

      const third = db
        .prepare('SELECT * FROM deployments WHERE app_id = ? AND deployment_number = 3')
        .get(appId) as any;
      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;
      expect(third.image_ref).toBe(image);
      expect(third.status).toBe('ready');
      expect(appRow.active_deployment_id).toBe(third.id);

      const secondRow = db
        .prepare('SELECT status FROM deployments WHERE id = ?')
        .get(second.body.deployment.id) as any;
      expect(secondRow.status).toBe('superseded');
    });

    it('removes orphan deployments left behind by a slug rename', async () => {
      const appId = await createBackendApp();
      await deploy('api-app');

      const expected = resourceNames(appId, 'api-app').deployment;
      expect(fakeApi.deployments.has(expected)).toBe(true);

      // Simulate a stale Deployment from before the app slug was renamed: it
      // carries the same app-id label but a different (legacy) name.
      const orphanName = `old-slug-${appId}`;
      const runtime = { port: 8080, healthPath: '/healthz', tier: 'small' as const };
      await fakeApi.applyDeployment(
        deploymentManifest({
          appId, slug: 'old-slug', deploymentId: 9999,
          envSecretName: envSecretName(randomUUID()), imageRef: image, runtime, replicas: 1,
        }),
      );
      expect(fakeApi.deployments.has(orphanName)).toBe(true);

      await reconcileBackendApps();

      expect(fakeApi.deployments.has(orphanName)).toBe(false);
      expect(fakeApi.deployments.has(expected)).toBe(true);
    });

    it('stops, starts, and restarts an app', async () => {
      await createBackendApp();
      await deploy('api-app');

      const stopped = await request(app).post('/api/apps/api-app/stop').set('Cookie', userCookie);
      expect(stopped.status).toBe(202);
      await waitForBackendOperations();
      let appRow = db.prepare(`SELECT * FROM apps WHERE slug = 'api-app'`).get() as any;
      expect(appRow.desired_state).toBe('stopped');
      expect(appRow.backend_status).toBe('stopped');
      expect(fakeApi.appliedDeployments.at(-1)?.spec.replicas).toBe(0);

      const started = await request(app).post('/api/apps/api-app/start').set('Cookie', userCookie);
      expect(started.status).toBe(202);
      await waitForBackendOperations();
      appRow = db.prepare(`SELECT * FROM apps WHERE slug = 'api-app'`).get() as any;
      expect(appRow.backend_status).toBe('running');

      const restarted = await request(app).post('/api/apps/api-app/restart').set('Cookie', userCookie);
      expect(restarted.status).toBe(202);
      await waitForBackendOperations();
      expect(fakeApi.deletedPods).toEqual(['app-pod']);
      appRow = db.prepare(`SELECT * FROM apps WHERE slug = 'api-app'`).get() as any;
      expect(appRow.backend_status).toBe('running');
    });

    it('rejects concurrent operations with 409', async () => {
      const appId = await createBackendApp();
      requestStop(appId);
      expect(() => requestDeploy(appId, { image, createdBy: userId })).toThrow(BackendError);
      expect(() => requestDeploy(appId, { image, createdBy: userId })).toThrow(
        'Another operation is in progress for this app',
      );
      await waitForBackendOperations();
    });

    it('rejects static version uploads and listings for backend apps', async () => {
      await createBackendApp();

      const upload = await request(app)
        .post('/api/apps/api-app/versions')
        .set('Cookie', userCookie)
        .attach('bundle', Buffer.from('zip'), 'bundle.zip');
      expect(upload.status).toBe(409);

      const listing = await request(app)
        .get('/api/apps/api-app/versions')
        .set('Cookie', userCookie);
      expect(listing.status).toBe(409);
    });

    it('serves pod logs for the selected deployment', async () => {
      await createBackendApp();
      await deploy('api-app');

      const logs = await request(app)
        .get('/api/apps/api-app/deployments/1/logs?follow=0')
        .set('Cookie', userCookie);
      expect(logs.status).toBe(200);
      expect(logs.text).toBe('hello\nworld\n');
    });

    it('deletes Kubernetes resources and frees the slug', async () => {
      const appId = await createBackendApp();
      await deploy('api-app');

      const deleted = await request(app)
        .delete('/api/apps/api-app')
        .set('Cookie', userCookie);
      expect(deleted.status).toBe(202);
      await waitForBackendOperations();

      expect(db.prepare('SELECT COUNT(*) as count FROM apps WHERE id = ?').get(appId)).toEqual({ count: 0 });
      expect(db.prepare('SELECT COUNT(*) as count FROM deployments WHERE app_id = ?').get(appId)).toEqual({ count: 0 });
      expect(fakeApi.deployments.size).toBe(0);
      expect(fakeApi.services.size).toBe(0);
      // The platform-level imagePullSecret is shared across apps and intentionally retained.
      expect(Array.from(fakeApi.secrets.keys())).toEqual(['deploypages-registry']);

      const recreated = await request(app)
        .post('/api/apps')
        .set('Cookie', userCookie)
        .send({
          slug: 'api-app',
          title: 'Reborn',
          kind: 'backend',
          runtimeConfig: { port: 8080, healthPath: '/' },
          tier: 'small',
        });
      expect(recreated.status).toBe(201);
    });

    it('keeps static apps unaffected', async () => {
      const created = await request(app)
        .post('/api/apps')
        .set('Cookie', userCookie)
        .send({ slug: 'plain-site', title: 'Plain' });
      expect(created.status).toBe(201);
      expect(created.body.app.kind).toBe('static');
      expect(created.body.app.runtimeConfig).toBe(null);
    });
  });

  describe('readiness and routing progress', () => {
    it('filters fake pods by app and deployment selectors and preserves labels when scaling', async () => {
      const runtime = { port: 8080, healthPath: '/', tier: 'small' as const };
      for (const appId of [1, 2]) {
        await fakeApi.applyDeployment(deploymentManifest({ appId, slug: `api-app`, deploymentId: appId + 10, envSecretName: envSecretName(randomUUID()), imageRef: image, runtime, replicas: 1 }));
      }
      const pods = await fakeApi.listPods(`${appSelector(1)},deploypages.io/deployment-id=11`);
      expect(pods).toHaveLength(1);
      expect(pods[0].metadata.labels?.['deploypages.io/deployment-id']).toBe('11');
      expect(await fakeApi.listPods(`${appSelector(1)},deploypages.io/deployment-id=12`)).toEqual([]);
      await fakeApi.applyDeployment({ metadata: { name: 'api-app-1' }, spec: { replicas: 0 } });
      expect(fakeApi.deployments.get('api-app-1')).toMatchObject({
        metadata: { generation: 2, labels: { 'deploypages.io/deployment-id': '11' } },
        status: { observedGeneration: 2, availableReplicas: 0 },
      });
      expect(await fakeApi.listPods(appSelector(1))).toEqual([]);
      expect(await fakeApi.listPods(appSelector(2))).toHaveLength(1);
    });

    it.each(['old deployment', 'old pod', 'terminating pod', 'unobserved generation'])(
      'does not consider an %s ready for the target deployment', async condition => {
        const appId = await createBackendApp();
        const response = await deploy('api-app');
        const deploymentId = response.body.deployment.id;
        const workload = fakeApi.deployments.get(`api-app-${appId}`)!;
        const pods = await fakeApi.listPods(appSelector(appId));
        if (condition === 'old deployment') workload.metadata.labels!['deploypages.io/deployment-id'] = 'old';
        if (condition === 'old pod') pods[0].metadata.labels!['deploypages.io/deployment-id'] = 'old';
        if (condition === 'terminating pod') pods[0].metadata.deletionTimestamp = new Date().toISOString();
        if (condition === 'unobserved generation') workload.status!.observedGeneration = workload.metadata.generation! - 1;
        vi.spyOn(fakeApi, 'listPods').mockResolvedValue(pods);
        expect((await inspectApp(appId, 'api-app', deploymentId)).ready).toBe(false);
      },
    );

    it('times out rather than succeeding from an old ready pod', async () => {
      const appId = await createBackendApp();
      fakeApi.podState = 'pending';
      fakeApi.extraPods = [{
        metadata: { name: 'old-ready', labels: { 'deploypages.io/app-id': String(appId), 'deploypages.io/deployment-id': 'old' } },
        status: { containerStatuses: [{ ready: true }] },
      }];
      await deploy('api-app');
      expect(getPublishProgress(appId)).toMatchObject({ status: 'failed', error: { stage: 'ready' } });
      expect(db.prepare('SELECT status FROM deployments WHERE app_id = ?').get(appId)).toEqual({ status: 'failed' });
      expect(fakeRouter.snapshots).toEqual([]);
    });

    it('ignores an old fatal pod when the target pod is ready', async () => {
      const appId = await createBackendApp();
      fakeApi.extraPods = [{
        metadata: { name: 'old-fatal', labels: { 'deploypages.io/app-id': String(appId), 'deploypages.io/deployment-id': 'old' } },
        status: { containerStatuses: [{ ready: false, state: { waiting: { reason: 'ImagePullBackOff' } } }] },
      }];
      await deploy('api-app');
      expect(getPublishProgress(appId)?.status).toBe('succeeded');
    });

    it('keeps ready containers running while routing is held or fails, then recovers on retry', async () => {
      const appId = await createBackendApp();
      fakeRouter.hold();
      fakeRouter.error = new Error('router unavailable: private-diagnostic');
      try {
        const response = await request(app).post('/api/apps/api-app/deployments')
          .set('Cookie', userCookie).send({ image });
        expect(response.status).toBe(202);
        await vi.waitFor(() => expect(fakeRouter.snapshots).toHaveLength(1));
        const held = (await status()).body.status;
        expect(held).toMatchObject({ backendStatus: 'running', deployment: { status: 'ready' },
          publishProgress: { runId: response.body.runId, status: 'running', finishedAt: null } });
        expect(held.publishProgress.steps).toContainEqual(expect.objectContaining({ id: 'route', status: 'running' }));
      } finally {
        fakeRouter.release?.();
        await waitForBackendOperations();
      }
      expect(getPublishProgress(appId)).toMatchObject({ status: 'warning', error: { stage: 'route' } });
      const warned = (await status()).body.status;
      expect(warned).toMatchObject({ backendStatus: 'running', deployment: { status: 'ready', failureReason: null } });
      expect(JSON.stringify(warned.publishProgress)).not.toContain('private-diagnostic');
      fakeRouter.error = null;
      await syncRoutesNow();
      expect(getPublishProgress(appId)).toMatchObject({ status: 'succeeded', error: null });
      expect(getPublishProgress(appId)?.steps).toContainEqual(expect.objectContaining({ id: 'route', status: 'succeeded' }));
    });

    it('does not let an in-flight old router snapshot complete a new run', async () => {
      const appId = await createBackendApp();
      await deploy('api-app');
      resetRouterSyncStateForTests();
      fakeRouter.snapshots = [];
      const oldRun = beginPublish(appId, 'manual');
      const deploymentId = (db.prepare('SELECT active_deployment_id AS id FROM apps WHERE id = ?').get(appId) as { id: number }).id;
      function routing(runId: string) {
        publishStep(appId, runId, 'queued', 'succeeded');
        updatePublish(appId, runId, progress => { progress.deploymentId = deploymentId; });
        publishStep(appId, runId, 'route', 'running');
      }
      routing(oldRun.runId);
      fakeRouter.hold();
      const syncing = syncRoutesNow();
      try {
        await vi.waitFor(() => expect(fakeRouter.snapshots).toHaveLength(1));
        const next = beginPublish(appId, 'manual');
        routing(next.runId);
        fakeRouter.release?.();
        await syncing;
        expect(getPublishProgress(appId)).toMatchObject({ runId: next.runId, status: 'running', finishedAt: null });
        await syncRoutesNow();
        expect(getPublishProgress(appId)).toMatchObject({ runId: next.runId, status: 'succeeded' });
      } finally {
        fakeRouter.release?.();
        await syncing;
      }
    });
  });

  describe('reconciler', () => {
    it('reapplies a missing deployment for a running app', async () => {
      const appId = await createBackendApp();
      await deploy('api-app');
      fakeApi.deployments.delete(`api-app-${appId}`);

      await reconcileBackendApps();

      const deployment = fakeApi.deployments.get(`api-app-${appId}`);
      expect(deployment?.spec?.replicas).toBe(1);
      expect(fakeApi.appliedDeployments.at(-1)?.spec.template.spec.containers[0].image).toBe(image);
    });

    it('marks a running app failed when its pod is fatal', async () => {
      const appId = await createBackendApp();
      await deploy('api-app');
      fakeApi.podState = 'fatal';

      await reconcileBackendApps();

      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;
      expect(appRow.backend_status).toBe('failed');
    });

    it('scales a stopped app back to zero when it drifts', async () => {
      const appId = await createBackendApp();
      await deploy('api-app');
      await request(app).post('/api/apps/api-app/stop').set('Cookie', userCookie);
      await waitForBackendOperations();

      const deployment = fakeApi.deployments.get(`api-app-${appId}`)!;
      deployment.spec = { replicas: 1 };
      await reconcileBackendApps();

      expect(fakeApi.appliedDeployments.at(-1)?.spec.replicas).toBe(0);
    });

    it.each([true, false])('converges an interrupted deployment only when target labels match (%s)', async targetMatches => {
      const appId = await createBackendApp();
      const inserted = db
        .prepare(
          `INSERT INTO deployments
             (app_id, deployment_number, image_ref, image_digest, config_snapshot, status, node_port, created_by)
           VALUES (?, 1, ?, ?, ?, 'deploying', 30000, ?)`,
        )
        .run(
          appId,
          image,
          `sha256:${digest}`,
          JSON.stringify({ port: 8080, healthPath: '/healthz', tier: 'small', envSecretName: secretName(appId) }),
          userId,
        );
      const deploymentId = Number(inserted.lastInsertRowid);
      db.prepare('UPDATE deployments SET started_at = ? WHERE id = ?').run(new Date().toISOString(), deploymentId);
      db.prepare(
        `UPDATE apps SET desired_state = 'running', backend_status = 'deploying', node_port = 30000 WHERE id = ?`,
      ).run(appId);
      fakeApi.deployments.set(`api-app-${appId}`, {
        metadata: {
          name: `api-app-${appId}`, generation: 1,
          labels: { 'deploypages.io/app-id': String(appId), 'deploypages.io/deployment-id': targetMatches ? String(deploymentId) : 'old' },
        },
        spec: { replicas: 1 },
        status: { availableReplicas: 1, observedGeneration: 1 },
      });

      await reconcileBackendApps();

      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;
      const deployment = db
        .prepare('SELECT status FROM deployments WHERE id = ?')
        .get(deploymentId) as any;
      expect(deployment.status).toBe(targetMatches ? 'ready' : 'deploying');
      expect(appRow.backend_status).toBe(targetMatches ? 'running' : 'deploying');
      expect(appRow.active_deployment_id).toBe(targetMatches ? deploymentId : null);
    });
  });

  describe('project configuration', () => {
    const branches = ['main', 'release'];
    const authCalls: GitAuth[] = [];
    const fakeValidator: GitValidator = {
      async validate(_url, auth) {
        authCalls.push(auth);
        return { branches };
      },
    };

    beforeEach(() => {
      authCalls.length = 0;
      setGitValidatorForTests(fakeValidator);
    });

    afterEach(() => {
      setGitValidatorForTests(null);
    });

    it('lists branches after validating a repository with transient credentials', async () => {
      await createBackendApp();

      const response = await request(app)
        .post('/api/apps/api-app/git/validate')
        .set('Cookie', userCookie)
        .send({ gitUrl, gitUsername: 'builder', gitPassword: 'git-secret' });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ ok: true, branches });
      expect(authCalls).toEqual([{ username: 'builder', password: 'git-secret' }]);
    });

    it('validates with the stored credentials when the password is omitted', async () => {
      await createBackendApp();
      await saveProject('api-app', { gitUrl, gitUsername: 'builder', gitPassword: 'git-secret' });
      authCalls.length = 0;

      const response = await request(app)
        .post('/api/apps/api-app/git/validate')
        .set('Cookie', userCookie)
        .send({ gitUrl });

      expect(response.status).toBe(200);
      expect(authCalls).toEqual([{ username: 'builder', password: 'git-secret' }]);
    });

    it('stores Git credentials encrypted and only reveals them to the owner', async () => {
      const appId = await createBackendApp();

      const saved = await saveProject('api-app', {
        gitUrl,
        gitUsername: 'builder',
        gitPassword: 's3cr3t-token',
        gitBranch: 'release',
        dockerfilePath: 'docker/Dockerfile',
      });

      expect(saved.status).toBe(200);
      expect(saved.body.config).toMatchObject({
        gitUrl,
        gitBranch: 'release',
        dockerfilePath: 'docker/Dockerfile',
        gitUsername: 'builder',
      });
      expect(JSON.stringify(saved.body)).not.toContain('s3cr3t-token');

      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;
      expect(appRow.git_secret).toMatch(/^v1:/);
      expect(appRow.git_secret).not.toContain('s3cr3t-token');

      const config = await request(app)
        .get('/api/apps/api-app/project-config')
        .set('Cookie', userCookie);
      expect(config.status).toBe(200);
      expect(config.body.config.gitPassword).toBe('s3cr3t-token');
      expect(config.headers['cache-control']).toBe('no-store');

      const otherUser = await request(app)
        .get('/api/apps/api-app/project-config')
        .set('Cookie', adminCookie);
      expect(otherUser.status).toBe(403);

      const listed = await request(app).get('/api/apps').set('Cookie', userCookie);
      expect(listed.body.apps[0].gitConfigured).toBe(true);
    });

    it('replaces environment variables and deletes removed keys', async () => {
      const appId = await createBackendApp();

      await saveProject('api-app', {
        gitUrl,
        env: { API_KEY: 'one', DB_URL: 'postgres://one' },
      });
      const second = await saveProject('api-app', {
        gitUrl,
        env: { API_KEY: 'two' },
      });
      expect(second.status).toBe(200);
      expect(second.body.config.env).toEqual({ API_KEY: 'two' });

      const secret = fakeApi.secrets.get(secretName(appId))!;
      expect(Object.keys(secret.data ?? {})).toEqual(['API_KEY']);
      expect(Buffer.from(secret.data!.API_KEY, 'base64').toString('utf8')).toBe('two');

      const cleared = await saveProject('api-app', { gitUrl, env: {} });
      expect(cleared.status).toBe(200);
      expect(cleared.body.config.env).toEqual({});
      expect(fakeApi.secrets.get(secretName(appId))).toEqual({ data: {} });
      expect(fakeApi.secretDeletes).toEqual([]);
      expect(fakeApi.secretWrites.at(-1)?.removed).toEqual(['API_KEY']);

      const rejected = await saveProject('api-app', {
        gitUrl,
        env: { 'bad-name': 'x' },
      });
      expect(rejected.status).toBe(400);
      expect(rejected.body.error).toMatch(/bad-name/);
    });

    it('returns saved environment values so the owner can edit them', async () => {
      const appId = await createBackendApp();
      await saveProject('api-app', {
        gitUrl,
        env: { API_KEY: 'secret', DB_URL: 'postgres://db' },
      });

      const config = await request(app)
        .get('/api/apps/api-app/project-config')
        .set('Cookie', userCookie);
      expect(config.status).toBe(200);
      expect(config.body.config.env).toEqual({ API_KEY: 'secret', DB_URL: 'postgres://db' });
      expect(config.body.config.envSecretName).toBe(secretName(appId));
    });

    it('clears stored credentials when username and password are both empty', async () => {
      const appId = await createBackendApp();
      await saveProject('api-app', { gitUrl, gitUsername: 'builder', gitPassword: 'git-secret' });

      const cleared = await saveProject('api-app', { gitUrl, gitUsername: '' });

      expect(cleared.status).toBe(200);
      expect(cleared.body.config).toMatchObject({ gitUsername: '' });
      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;
      expect(appRow.git_secret).toBe(null);
      expect(appRow.git_username).toBe(null);
    });

    it('rejects credentials for non-http URLs and changing the username without a password', async () => {
      await createBackendApp();

      const ssh = await saveProject('api-app', {
        gitUrl: 'git@git.example.com:team/api.git',
        gitUsername: 'builder',
        gitPassword: 'git-secret',
      });
      expect(ssh.status).toBe(400);
      expect(ssh.body.error).toMatch(/http\(s\)/);

      await saveProject('api-app', { gitUrl, gitUsername: 'builder', gitPassword: 'git-secret' });
      const changed = await saveProject('api-app', { gitUrl, gitUsername: 'other' });
      expect(changed.status).toBe(400);
      expect(changed.body.error).toMatch(/changing the username/i);
    });
  });

  describe('publish pipeline', () => {
    const builtDigest = `sha256:${'c'.repeat(64)}`;
    const builtImage = `registry.example.com/api-app@${builtDigest}`;
    const buildCommit = 'abcdef1234567890';

    class FakeBuildRunner implements BuildRunner {
      calls: BuildRequest[] = [];
      result: BuildResult = { imageRef: builtImage, digest: builtDigest, commit: buildCommit, log: '' };
      error: Error | null = null;
      gate: Promise<void> | null = null;
      release: (() => void) | null = null;

      hold(): void {
        this.gate = new Promise(resolve => {
          this.release = resolve;
        });
      }

      callbacks: Array<BuildStepCallback | undefined> = [];

      async build(request: BuildRequest, onStep?: BuildStepCallback, _onOutput?: BuildOutputCallback): Promise<BuildResult> {
        this.calls.push(request);
        this.callbacks.push(onStep);
        for (const step of ['clone', 'commit', 'registry'] as const) {
          onStep?.(step, 'running');
          onStep?.(step, 'succeeded');
        }
        onStep?.('build', 'running');
        if (this.gate) await this.gate;
        if (this.error) {
          onStep?.('build', 'failed');
          throw this.error;
        }
        onStep?.('build', 'succeeded');
        for (const step of ['push', 'digest'] as const) {
          onStep?.(step, 'running');
          onStep?.(step, 'succeeded');
        }
        return this.result;
      }
    }

    let runner: FakeBuildRunner;

    function build(slug = 'api-app') {
      return request(app).post(`/api/apps/${slug}/builds`).set('Cookie', userCookie);
    }

    async function finishBuilds(): Promise<void> {
      await waitForBuildQueue();
      await waitForBackendOperations();
    }

    beforeEach(() => {
      runner = new FakeBuildRunner();
      setBuildRunnerForTests(runner);
    });

    afterEach(async () => {
      runner.release?.();
      fakeRouter.release?.();
      await finishBuilds();
      setBuildRunnerForTests(null);
    });

    it('validates repository, branch, and Dockerfile settings', () => {
      expect(validateBuildConfig({ gitUrl: 'https://git.example.com/team/api.git' })).toEqual({
        gitUrl: 'https://git.example.com/team/api.git',
        gitBranch: 'main',
        dockerfilePath: 'Dockerfile',
      });
      expect(
        validateBuildConfig({
          gitUrl: 'git@git.example.com:team/api.git',
          gitBranch: 'release/1.0',
          dockerfilePath: 'docker/Dockerfile',
        }),
      ).toEqual({
        gitUrl: 'git@git.example.com:team/api.git',
        gitBranch: 'release/1.0',
        dockerfilePath: 'docker/Dockerfile',
      });
      expect(() => validateBuildConfig({ gitUrl: 'ftp://git.example.com/api.git' })).toThrow(BackendError);
      expect(() =>
        validateBuildConfig({ gitUrl: 'https://git.example.com/api.git', gitBranch: 'bad branch' }),
      ).toThrow(BackendError);
      expect(() =>
        validateBuildConfig({ gitUrl: 'https://git.example.com/api.git', dockerfilePath: '../Dockerfile' }),
      ).toThrow(BackendError);
      expect(() =>
        validateBuildConfig({ gitUrl: 'https://git.example.com/api.git', dockerfilePath: '/Dockerfile' }),
      ).toThrow(BackendError);
      expect(() =>
        validateBuildConfig({ gitUrl: 'https://git.example.com/api.git', dockerfilePath: 'docker\\Dockerfile' }),
      ).toThrow(BackendError);
    });

    it('exposes the derived image repository', async () => {
      await createBackendApp();

      const response = await request(app).get('/api/apps/api-app/build').set('Cookie', userCookie);

      expect(response.status).toBe(200);
      expect(response.body.build).toMatchObject({
        enabled: true,
        imageRepo: 'registry.example.com/api-app',
        gitBranch: 'main',
        dockerfilePath: 'Dockerfile',
      });

      const configResponse = await request(app).get('/api/apps/config').set('Cookie', userCookie);
      expect(configResponse.body.backendBuildEnabled).toBe(true);
    });

    it('builds with the saved project configuration, pushes, and deploys the digest', async () => {
      await createBackendApp();
      const saved = await saveProject('api-app', {
        gitUrl,
        gitBranch: 'release',
        dockerfilePath: 'docker/Dockerfile',
        gitUsername: 'builder',
        gitPassword: 'git-secret',
      });
      expect(saved.status).toBe(200);
      runner.result = { imageRef: builtImage, digest: builtDigest, commit: buildCommit, log: 'Step 1/3 : FROM node:20\nStep 2/3 : COPY . .\nStep 3/3 : CMD npm start' };

      const response = await build();

      expect(response.status).toBe(202);
      expect(response.body).toMatchObject({
        status: 'queued',
        build: { imageRepo: 'registry.example.com/api-app' },
      });

      await finishBuilds();

      expect(runner.calls).toEqual([
        {
          appId: expect.any(Number),
          gitUrl,
          gitBranch: 'release',
          dockerfilePath: 'docker/Dockerfile',
          imageRepo: 'registry.example.com/api-app',
          gitCredentials: { username: 'builder', password: 'git-secret' },
        },
      ]);

      const deployment = db.prepare('SELECT * FROM deployments').get() as any;
      expect(deployment).toMatchObject({
        status: 'ready',
        image_ref: builtImage,
        image_digest: builtDigest,
        git_commit: buildCommit,
      });
      const appRow = db.prepare('SELECT * FROM apps WHERE slug = ?').get('api-app') as any;
      expect(appRow).toMatchObject({
        ci_status: 'success',
        active_deployment_id: deployment.id,
        backend_status: 'running',
        git_branch: 'release',
      });
      expect(appRow.git_secret).toMatch(/^v1:/);
      expect(appRow.git_secret).not.toContain('git-secret');
      const progress = (await status()).body.status.publishProgress;
      expect(progress).toMatchObject({ runId: response.body.runId, status: 'succeeded', deploymentId: deployment.id,
        result: { gitCommit: buildCommit, imageRef: builtImage, imageDigest: builtDigest }, finishedAt: expect.any(String) });
      expect(progress.buildLog).toBe('Step 1/3 : FROM node:20\nStep 2/3 : COPY . .\nStep 3/3 : CMD npm start');
      const buildStep = progress.steps.find((step: { id: string; log?: string }) => step.id === 'build');
      expect(buildStep?.log).toBe('Step 1/3 : FROM node:20\nStep 2/3 : COPY . .\nStep 3/3 : CMD npm start');
      for (const id of ['clone', 'commit', 'registry', 'build', 'push', 'digest', 'enqueue', 'service', 'workload', 'ready', 'route']) {
        expect(progress.steps).toContainEqual(expect.objectContaining({ id, status: 'succeeded', startedAt: expect.any(String), finishedAt: expect.any(String) }));
      }
    });

    it('rejects builds before the project configuration is saved', async () => {
      await createBackendApp();

      const response = await build();

      expect(response.status).toBe(409);
      expect(response.body.error).toMatch(/project configuration/i);
      expect(runner.calls).toEqual([]);
    });

    it('exposes building progress and rejects config saves, manual publishes and duplicate builds', async () => {
      const appId = await createBackendApp();
      await saveProject('api-app', { gitUrl });
      runner.hold();
      try {
        const started = await build().send({ expectedConfigRevision: 1 });
        expect(started.status).toBe(202);
        expect(started.body.runId).toEqual(expect.any(String));
        const current = (await status()).body.status;
        expect(current).toMatchObject({ ciStatus: 'building', publishProgress: {
          runId: started.body.runId, mode: 'build', configRevision: 1, status: 'running', deploymentId: null,
        } });
        expect(current.publishProgress.steps).toContainEqual(expect.objectContaining({ id: 'build', status: 'running', finishedAt: null }));
        for (const id of ['clone', 'commit', 'registry']) {
          expect(current.publishProgress.steps).toContainEqual(expect.objectContaining({ id, status: 'succeeded' }));
        }
        const writes = spyOnK8sWrites();
        const changes = databaseChanges();
        const second = await build();
        expect(second.status).toBe(409);
        expect(second.body.error).toMatch(/already in progress/i);
        expect((await saveProject('api-app', { gitUrl, port: 9090, env: { KEY: 'blocked' } })).status).toBe(409);
        expect((await request(app).post('/api/apps/api-app/deployments').set('Cookie', userCookie).send({ image })).status).toBe(409);
        expect((await preview()).body.preview.canPublish).toBe(false);
        expect(databaseChanges()).toBe(changes);
        writes.forEach(write => expect(write).not.toHaveBeenCalled());
      } finally {
        runner.release?.();
        await finishBuilds();
      }
      expect(getPublishProgress(appId)?.status).toBe('succeeded');
    });

    it('does not report publish success merely because CI succeeded before readiness', async () => {
      const appId = await createBackendApp();
      await saveProject('api-app', { gitUrl });
      fakeApi.podState = 'pending';
      expect((await build()).status).toBe(202);
      await waitForBuildQueue();
      await vi.waitFor(() => expect(getPublishProgress(appId)?.steps).toContainEqual(
        expect.objectContaining({ id: 'ready', status: 'running' }),
      ));
      expect((await status()).body.status).toMatchObject({ ciStatus: 'success', backendStatus: 'deploying',
        publishProgress: { status: 'running', finishedAt: null } });
      await waitForBackendOperations();
      expect(getPublishProgress(appId)).toMatchObject({ status: 'failed', error: { stage: 'ready' } });
      expect((await status()).body.status.ciStatus).toBe('success');
      expect(fakeRouter.snapshots).toEqual([]);
    });

    it('ignores callbacks from the previous build while a new run is building', async () => {
      const appId = await createBackendApp();
      await saveProject('api-app', { gitUrl });
      expect((await build()).status).toBe(202);
      await finishBuilds();
      const oldCallback = runner.callbacks[0]!;
      runner.hold();
      try {
        const next = await build();
        expect(next.status).toBe(202);
        const before = getPublishProgress(appId);
        oldCallback('clone', 'running');
        oldCallback('build', 'failed');
        oldCallback('push', 'succeeded');
        expect(getPublishProgress(appId)).toEqual(before);
        expect(before?.runId).toBe(next.body.runId);
      } finally {
        runner.release?.();
        await finishBuilds();
      }
      expect(getPublishProgress(appId)?.status).toBe('succeeded');
    });

    it.each([
      { port: 9090 },
      { env: { API_KEY: 'changed-value' } },
    ])('redeploys the same digest after configuration changes: %j', async change => {
      const appId = await createBackendApp();
      await saveProject('api-app', { gitUrl, env: { API_KEY: 'initial-value' } });
      await deploy('api-app', builtImage);
      const previous = db.prepare('SELECT * FROM deployments WHERE app_id = ?').get(appId) as any;
      expect((await saveProject('api-app', { gitUrl, ...change })).status).toBe(200);
      expect((await build()).status).toBe(202);
      await finishBuilds();
      const deployments = db.prepare('SELECT * FROM deployments WHERE app_id = ? ORDER BY deployment_number').all(appId) as any[];
      expect(deployments).toHaveLength(2);
      expect(deployments[0]).toMatchObject({ id: previous.id, status: 'superseded', git_commit: null, config_snapshot: previous.config_snapshot });
      expect(JSON.parse(deployments[1].config_snapshot).projectConfigRevision).toBe(2);
      expect(getPublishProgress(appId)).toMatchObject({ status: 'succeeded', reusedDeployment: false, deploymentId: deployments[1].id });
      if ('port' in change) {
        expect(fakeApi.services.get(`api-app-${appId}-svc`)?.spec?.ports?.[0].port).toBe(9090);
      } else {
        expect(Buffer.from(fakeApi.secrets.get(secretName(appId))!.data!.API_KEY, 'base64').toString()).toBe('changed-value');
      }
    });

    it.each(['unobserved generation', 'old deployment', 'missing service', 'wrong service port'])(
      'redeploys the same digest rather than reusing a target with %s', async condition => {
        const appId = await createBackendApp();
        await saveProject('api-app', { gitUrl });
        await deploy('api-app', builtImage);
        const workload = fakeApi.deployments.get(`api-app-${appId}`)!;
        if (condition === 'unobserved generation') workload.status!.observedGeneration = workload.metadata.generation! - 1;
        if (condition === 'old deployment') workload.metadata.labels!['deploypages.io/deployment-id'] = 'old';
        if (condition === 'missing service') fakeApi.services.delete(`api-app-${appId}-svc`);
        if (condition === 'wrong service port') fakeApi.services.get(`api-app-${appId}-svc`)!.spec!.ports![0].port = 9090;
        expect((await build()).status).toBe(202);
        await finishBuilds();
        expect(db.prepare('SELECT COUNT(*) AS count FROM deployments WHERE app_id = ?').get(appId)).toEqual({ count: 2 });
        expect(getPublishProgress(appId)).toMatchObject({ status: 'succeeded', reusedDeployment: false });
      },
    );

    it('records failed builds without deploying', async () => {
      await createBackendApp();
      await saveProject('api-app', { gitUrl });
      runner.error = new BuildError('docker build failed: exit 1', 'Step 5/5 : RUN npm run build\nnpm ERR! missing script');

      expect((await build()).status).toBe(202);
      await finishBuilds();

      const appRow = db.prepare('SELECT * FROM apps WHERE slug = ?').get('api-app') as any;
      expect(appRow).toMatchObject({
        ci_status: 'failed',
        ci_error: 'Image build failed. Check the publish progress for the failing stage.',
        backend_status: 'none',
      });
      const progress = getPublishProgress(appRow.id);
      expect(progress).toMatchObject({
        status: 'failed', error: { stage: 'build', code: 'stage_failed' }, finishedAt: expect.any(String),
      });
      expect(progress?.steps).toContainEqual(expect.objectContaining({ id: 'push', status: 'skipped' }));
      expect(progress?.error?.message).not.toContain('docker build failed: exit 1');
      expect(progress?.buildLog).toBe('Step 5/5 : RUN npm run build\nnpm ERR! missing script');
      const failedBuildStep = progress?.steps.find(step => step.id === 'build');
      expect(failedBuildStep?.log).toBe('Step 5/5 : RUN npm run build\nnpm ERR! missing script');
      const count = db.prepare('SELECT COUNT(*) AS count FROM deployments').get() as any;
      expect(count.count).toBe(0);
    });

    it('skips deployment only for an unchanged configuration and ready target without rewriting history', async () => {
      await createBackendApp();
      await saveProject('api-app', { gitUrl });
      await deploy('api-app', builtImage);
      const historical = db.prepare('SELECT * FROM deployments').get();

      expect((await build()).status).toBe(202);
      await finishBuilds();

      const count = db.prepare('SELECT COUNT(*) AS count FROM deployments').get() as any;
      expect(count.count).toBe(1);
      const deployment = db.prepare('SELECT * FROM deployments').get() as any;
      expect(deployment).toEqual(historical);
      expect(deployment).toMatchObject({ image_digest: builtDigest, git_commit: null });
      expect(getPublishProgress(deployment.app_id)).toMatchObject({
        status: 'succeeded', reusedDeployment: true, deploymentId: deployment.id,
        result: { gitCommit: buildCommit, deployedGitCommit: null },
      });
      expect(fakeApi.appliedDeployments).toHaveLength(1);
    });

    it('rejects build results outside the approved registry', async () => {
      await createBackendApp();
      await saveProject('api-app', { gitUrl });
      runner.result = {
        imageRef: `other.example.com/team/api@sha256:${builtDigest}`,
        digest: builtDigest,
        commit: buildCommit,
        log: '',
      };

      expect((await build()).status).toBe(202);
      await finishBuilds();

      const appRow = db.prepare('SELECT * FROM apps WHERE slug = ?').get('api-app') as any;
      expect(appRow.ci_status).toBe('failed');
      expect(appRow.ci_error).toBe('Image build failed. Check the publish progress for the failing stage.');
      expect(getPublishProgress(appRow.id)).toMatchObject({ status: 'failed', error: { stage: 'digest', code: 'stage_failed' } });
      const count = db.prepare('SELECT COUNT(*) AS count FROM deployments').get() as any;
      expect(count.count).toBe(0);
    });
  });

  describe('publish progress persistence', () => {
    it.each(['queued', 'building'] as const)('marks an interrupted %s build and progress failed on restart', async ciStatus => {
      const appId = await createBackendApp();
      const progress = beginPublish(appId, 'build');
      if (ciStatus === 'building') {
        publishStep(appId, progress.runId, 'queued', 'succeeded');
        publishStep(appId, progress.runId, 'build', 'running');
      }
      db.prepare('UPDATE apps SET ci_status = ? WHERE id = ?').run(ciStatus, appId);
      resetStaleBuilds();
      expect(db.prepare('SELECT ci_status, ci_error FROM apps WHERE id = ?').get(appId)).toEqual({
        ci_status: 'failed', ci_error: 'Platform restarted during build',
      });
      expect(getPublishProgress(appId)).toMatchObject({
        runId: progress.runId, status: 'failed', finishedAt: expect.any(String),
        error: { stage: ciStatus === 'queued' ? 'queued' : 'build', code: 'platform_restarted' },
      });
      expect(getPublishProgress(appId)?.steps.some(step => ['running', 'pending'].includes(step.status))).toBe(false);
    });

    it('leaves submitted and completed runs for reconciliation rather than interrupting them', async () => {
      const appId = await createBackendApp();
      await deploy('api-app');
      const completed = getPublishProgress(appId);
      resetStaleBuilds();
      expect(getPublishProgress(appId)).toEqual(completed);
      const submitted = beginPublish(appId, 'manual');
      publishStep(appId, submitted.runId, 'queued', 'succeeded');
      updatePublish(appId, submitted.runId, progress => { progress.deploymentId = completed!.deploymentId; });
      publishStep(appId, submitted.runId, 'ready', 'running');
      const before = getPublishProgress(appId);
      resetStaleBuilds();
      expect(getPublishProgress(appId)).toEqual(before);
    });

    it('ignores stale run updates, steps and failures without changing the current run', async () => {
      const appId = await createBackendApp();
      const old = beginPublish(appId, 'build');
      const current = beginPublish(appId, 'manual');
      expect(current.runId).not.toBe(old.runId);
      updatePublish(appId, old.runId, progress => { progress.result.gitCommit = 'stale'; });
      publishStep(appId, old.runId, 'build', 'failed');
      failPublish(appId, old.runId);
      expect(getPublishProgress(appId)).toEqual(current);
      expect(getPublishProgress(appId)?.steps.map(step => step.id)).not.toContain('clone');
    });

    it.each(['run', 'port', 'active deployment', 'app status', 'route status'])(
      'rejects stale route confirmation with mismatched %s', async mismatch => {
        const appId = await createBackendApp();
        await deploy('api-app');
        const deploymentId = getPublishProgress(appId)!.deploymentId;
        const progress = beginPublish(appId, 'manual');
        publishStep(appId, progress.runId, 'queued', 'succeeded');
        updatePublish(appId, progress.runId, next => { next.deploymentId = deploymentId; });
        publishStep(appId, progress.runId, 'route', 'running');
        const route = { appId, nodePort: 30000, status: 'running', runId: progress.runId };
        if (mismatch === 'run') route.runId = 'stale-run';
        if (mismatch === 'port') route.nodePort = 30001;
        if (mismatch === 'active deployment') db.prepare('UPDATE apps SET active_deployment_id = NULL WHERE id = ?').run(appId);
        if (mismatch === 'app status') db.prepare("UPDATE apps SET backend_status = 'deploying' WHERE id = ?").run(appId);
        if (mismatch === 'route status') route.status = 'deploying';
        const before = getPublishProgress(appId);
        confirmPublishRoutes([route]);
        expect(getPublishProgress(appId)).toEqual(before);
      },
    );
  });

  describe('admin overview', () => {
    it('reports cluster info and allocated resources', async () => {
      await createBackendApp();
      fakeApi.podState = 'fatal';
      await deploy('api-app');

      const response = await request(app).get('/api/admin/backend').set('Cookie', adminCookie);
      expect(response.status).toBe(200);
      expect(response.body.enabled).toBe(true);
      expect(response.body).not.toHaveProperty('apps');
      expect(response.body).not.toHaveProperty('failedDeployments');
      expect(response.body).not.toHaveProperty('users');
      expect(response.body).not.toHaveProperty('quota');
      expect(response.body).not.toHaveProperty('nodePort');
      expect(response.body).not.toHaveProperty('pods');
      expect(response.body.cluster).toMatchObject({
        namespace: 'deploypages',
        connected: true,
      });
      expect(response.body.cluster.server).toEqual(expect.any(String));
      expect(response.body.nodeIps).toEqual(['10.1.1.1', '10.1.1.2']);
      expect(response.body.tiers).toMatchObject({
        small: { cpu: '250m', memory: '256Mi' },
      });
      expect(response.body.allocated).toMatchObject({
        cpuMillicores: 250,
        memoryBytes: 256 * 1024 * 1024,
        appCount: 1,
      });
      expect(response.body.nodes).toEqual(expect.any(Array));
      expect(response.body.nodes).toHaveLength(2);
      expect(response.body.nodes[0]).toMatchObject({
        internalIp: '10.1.1.1',
        allocatableCpu: '2000m',
        usageCpu: '500m',
      });
    });
  });
});
