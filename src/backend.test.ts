import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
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
  type K8sPod,
  type K8sService,
} from './k8s-client.js';
import {
  resetRouterSyncStateForTests,
  setNginxRouterForTests,
  type NginxRouteSnapshot,
  type NginxRouter,
} from './nginx-router-client.js';
import { allocateNodePort, isNodePortFree, usedNodePorts } from './nodeport-allocator.js';
import { parseImageRef } from './backend-image.js';
import { deploymentManifest } from './k8s-templates.js';
import {
  BackendError,
  requestDeploy,
  requestStop,
  validateEnvInput,
  validateRuntimeInput,
  waitForBackendOperations,
} from './backend-service.js';
import { reconcileBackendApps } from './backend-reconciler.js';
import { KubeConnectionError } from './k8s-connection.js';

const digest = 'a'.repeat(64);
const secondDigest = 'b'.repeat(64);
const image = `registry.example.com/team/api@sha256:${digest}`;
const secondImage = `registry.example.com/team/api@sha256:${secondDigest}`;

class FakeNginxRouter implements NginxRouter {
  snapshots: NginxRouteSnapshot[] = [];

  async sync(snapshot: NginxRouteSnapshot): Promise<void> {
    this.snapshots.push(snapshot);
  }
}

class FakeK8sApi implements K8sApi {
  deployments = new Map<string, K8sDeployment>();
  services = new Map<string, K8sService>();
  secrets = new Map<string, { data?: Record<string, string> }>();
  appliedDeployments: Array<Record<string, any>> = [];
  deletedPods: string[] = [];
  failServiceNodePorts = new Set<number>();
  podState: 'ready' | 'fatal' = 'ready';
  private suppressedPodLists = 0;

  async applyDeployment(manifest: Record<string, unknown>): Promise<void> {
    this.appliedDeployments.push(manifest as Record<string, any>);
    const metadata = manifest.metadata as { name: string };
    const replicas = Number((manifest.spec as { replicas?: number })?.replicas ?? 0);
    this.deployments.set(metadata.name, {
      metadata: { name: metadata.name },
      spec: { replicas },
      status: { availableReplicas: replicas > 0 ? 1 : 0 },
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

  async applySecret(manifest: Record<string, unknown>): Promise<void> {
    const metadata = manifest.metadata as { name: string };
    const stringData = (manifest.stringData as Record<string, string>) ?? {};
    this.secrets.set(metadata.name, {
      data: Object.fromEntries(Object.keys(stringData).map(key => [key, ''])),
    });
  }

  secretError: Error | null = null;

  async getSecret(name: string) {
    if (this.secretError) throw this.secretError;
    return this.secrets.get(name) ?? null;
  }

  async getDeployment(name: string) {
    return this.deployments.get(name) ?? null;
  }

  async getService(name: string) {
    return this.services.get(name) ?? null;
  }

  async deleteDeployment(name: string) {
    this.deployments.delete(name);
  }

  async deleteService(name: string) {
    this.services.delete(name);
  }

  async deleteSecret(name: string) {
    this.secrets.delete(name);
  }

  async listPods(): Promise<K8sPod[]> {
    if (this.suppressedPodLists > 0) {
      this.suppressedPodLists--;
      return [];
    }
    const replicas = [...this.deployments.values()].reduce(
      (sum, deployment) => sum + (deployment.spec?.replicas ?? 0),
      0,
    );
    if (replicas === 0) return [];
    if (this.podState === 'fatal') {
      return [
        {
          metadata: { name: 'app-pod' },
          status: {
            containerStatuses: [
              {
                ready: false,
                state: {
                  waiting: { reason: 'ImagePullBackOff', message: 'pull access denied' },
                },
              },
            ],
          },
        },
      ];
    }
    return [{ metadata: { name: 'app-pod' }, status: { containerStatuses: [{ ready: true }] } }];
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
}

describe('backend hosting', () => {
  const original = {
    enabled: config.backend.enabled,
    nodeIps: [...config.backend.nodeIps],
    registryPrefixes: [...config.backend.registryPrefixes],
    nodePort: { ...config.backend.nodePort },
    deployTimeoutMs: config.backend.deployTimeoutMs,
    pollIntervalMs: config.backend.pollIntervalMs,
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
  });

  afterAll(() => {
    config.backend.enabled = original.enabled;
    config.backend.nodeIps = original.nodeIps;
    config.backend.registryPrefixes = original.registryPrefixes;
    config.backend.nodePort = original.nodePort;
    config.backend.deployTimeoutMs = original.deployTimeoutMs;
    config.backend.pollIntervalMs = original.pollIntervalMs;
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
    db.prepare('UPDATE users SET can_deploy_backend = 1 WHERE id = ?').run(userId);
  });

  afterEach(async () => {
    await waitForBackendOperations();
    resetRouterSyncStateForTests();
    setK8sApiForTests(null);
    setNginxRouterForTests(null);
    db.exec('DELETE FROM deployments');
    db.exec('DELETE FROM apps');
    db.exec('DELETE FROM users');
  });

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

  async function deploy(slug: string, ref = image, env?: Record<string, string>) {
    const response = await request(app)
      .post(`/api/apps/${slug}/deployments`)
      .set('Cookie', userCookie)
      .send(env ? { image: ref, env } : { image: ref });
    expect(response.status).toBe(202);
    await waitForBackendOperations();
    return response;
  }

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
        deploymentId: 12,
        imageRef: image,
        runtime: { port: 8080, healthPath: '/healthz', tier: 'medium' },
        replicas: 1,
      }) as any;
      const container = manifest.spec.template.spec.containers[0];

      expect(manifest.spec.strategy.type).toBe('Recreate');
      expect(container.image).toBe(image);
      expect(container.envFrom).toEqual([{ secretRef: { name: 'env-app-7' } }]);
      expect(container.env).toEqual([
        { name: 'PORT', value: '8080' },
        { name: 'HOME', value: '/tmp' },
      ]);
      expect(container.resources.limits).toEqual({ cpu: '500m', memory: '512Mi' });
      expect(manifest.spec.template.spec.volumes).toEqual([
        { name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '64Mi' } },
      ]);
      expect(manifest.spec.template.spec.securityContext.runAsNonRoot).toBe(true);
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

  describe('pilot access', () => {
    it('lets admins grant backend access and rejects non-pilot creation', async () => {
      const outsider = await request(app)
        .post('/api/auth/register')
        .send({ email: 'outsider@example.com', password: 'password123' });
      const outsiderId = outsider.body.user.id;

      const denied = await request(app)
        .post('/api/apps')
        .set('Cookie', outsider.headers['set-cookie'][0])
        .send({ slug: 'outsider-app', title: 'Nope', kind: 'backend', runtimeConfig: { port: 8080, healthPath: '/' }, tier: 'small' });
      expect(denied.status).toBe(403);

      const granted = await request(app)
        .put(`/api/admin/users/${outsiderId}/backend-pilot`)
        .set('Cookie', adminCookie)
        .send({ enabled: true });
      expect(granted.status).toBe(200);
      expect(granted.body.canDeployBackend).toBe(true);

      const created = await request(app)
        .post('/api/apps')
        .set('Cookie', outsider.headers['set-cookie'][0])
        .send({ slug: 'outsider-app', title: 'Now allowed', kind: 'backend', runtimeConfig: { port: 8080, healthPath: '/' }, tier: 'small' });
      expect(created.status).toBe(201);
      expect(created.body.app.kind).toBe('backend');

      const invalidToggle = await request(app)
        .put(`/api/admin/users/${outsiderId}/backend-pilot`)
        .set('Cookie', adminCookie)
        .send({ enabled: 'yes' });
      expect(invalidToggle.status).toBe(400);

      const summary = await request(app).get('/api/admin/backend').set('Cookie', adminCookie);
      expect(summary.status).toBe(200);
      expect(summary.body.users.some((user: any) => user.id === outsiderId && user.canDeployBackend)).toBe(true);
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
    it('deploys an image, exposes the app, and stores env names only', async () => {
      const appId = await createBackendApp();
      const response = await deploy('api-app', image, { API_KEY: 'secret', DATABASE_URL: 'postgres://db' });
      expect(response.body.deployment.deploymentNumber).toBe(1);

      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;
      expect(appRow.backend_status).toBe('running');
      expect(appRow.desired_state).toBe('running');
      expect(appRow.node_port).toBe(30000);
      expect(appRow.active_deployment_id).toBe(response.body.deployment.id);

      const deployment = db.prepare('SELECT * FROM deployments WHERE id = ?').get(response.body.deployment.id) as any;
      expect(deployment.status).toBe('ready');
      expect(deployment.image_ref).toBe(image);

      const secret = fakeApi.secrets.get(`env-app-${appId}`);
      expect(Object.keys(secret?.data ?? {}).sort()).toEqual(['API_KEY', 'DATABASE_URL']);
      expect(fakeApi.services.get(`app-${appId}-svc`)).toBeTruthy();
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

    it('redeploys on a new container port while keeping the NodePort', async () => {
      const appId = await createBackendApp();
      await deploy('api-app');

      const invalid = await request(app)
        .post('/api/apps/api-app/deployments')
        .set('Cookie', userCookie)
        .send({ image: secondImage, port: 80 });
      expect(invalid.status).toBe(400);

      const response = await request(app)
        .post('/api/apps/api-app/deployments')
        .set('Cookie', userCookie)
        .send({ image: secondImage, port: 9090 });
      expect(response.status).toBe(202);
      await waitForBackendOperations();

      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;
      expect(appRow.node_port).toBe(30000);
      expect(JSON.parse(appRow.runtime_config)).toMatchObject({ port: 9090 });

      const service = fakeApi.services.get(`app-${appId}-svc`) as any;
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
      expect(response.body.error).toMatch(/not configured/);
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
      expect(deleted.status).toBe(200);
      await waitForBackendOperations();

      expect(db.prepare('SELECT COUNT(*) as count FROM apps WHERE id = ?').get(appId)).toEqual({ count: 0 });
      expect(db.prepare('SELECT COUNT(*) as count FROM deployments WHERE app_id = ?').get(appId)).toEqual({ count: 0 });
      expect(fakeApi.deployments.size).toBe(0);
      expect(fakeApi.services.size).toBe(0);
      expect(fakeApi.secrets.size).toBe(0);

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

  describe('reconciler', () => {
    it('reapplies a missing deployment for a running app', async () => {
      const appId = await createBackendApp();
      await deploy('api-app');
      fakeApi.deployments.delete(`app-${appId}`);

      await reconcileBackendApps();

      const deployment = fakeApi.deployments.get(`app-${appId}`);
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

      const deployment = fakeApi.deployments.get(`app-${appId}`)!;
      deployment.spec = { replicas: 1 };
      await reconcileBackendApps();

      expect(fakeApi.appliedDeployments.at(-1)?.spec.replicas).toBe(0);
    });

    it('converges an interrupted deployment when the pod is ready', async () => {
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
          JSON.stringify({ port: 8080, healthPath: '/healthz', tier: 'small' }),
          userId,
        );
      const deploymentId = Number(inserted.lastInsertRowid);
      db.prepare(
        `UPDATE apps SET desired_state = 'running', backend_status = 'deploying', node_port = 30000 WHERE id = ?`,
      ).run(appId);
      fakeApi.deployments.set(`app-${appId}`, {
        metadata: { name: `app-${appId}` },
        spec: { replicas: 1 },
        status: { availableReplicas: 1 },
      });

      await reconcileBackendApps();

      const appRow = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;
      const deployment = db
        .prepare('SELECT status FROM deployments WHERE id = ?')
        .get(deploymentId) as any;
      expect(deployment.status).toBe('ready');
      expect(appRow.backend_status).toBe('running');
      expect(appRow.active_deployment_id).toBe(deploymentId);
    });
  });

  describe('admin overview', () => {
    it('lists backend apps with NodePort usage and failed deployments', async () => {
      await createBackendApp();
      fakeApi.podState = 'fatal';
      await deploy('api-app');

      const response = await request(app).get('/api/admin/backend').set('Cookie', adminCookie);
      expect(response.status).toBe(200);
      expect(response.body.enabled).toBe(true);
      expect(response.body.nodePort.used).toEqual([30000]);
      expect(response.body.apps[0]).toMatchObject({ slug: 'api-app', backendStatus: 'failed', nodePort: 30000 });
      expect(response.body.failedDeployments[0]).toMatchObject({
        slug: 'api-app',
        deploymentNumber: 1,
        status: 'failed',
      });
      expect(response.body.users[0]).toMatchObject({
        id: userId,
        canDeployBackend: true,
        usage: { appCount: 1, cpuMillicores: 250 },
      });
    });
  });
});
