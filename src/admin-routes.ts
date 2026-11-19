import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { promises as fsPromises } from 'fs';
import { db } from './db.js';
import { requireAdmin } from './auth.js';
import { config, type BackendTier } from './config.js';
import { getNginxActiveConnections } from './nginx-status.js';
import { toIsoUtc } from './time.js';
import {
  BackendError,
  backendEnvSecretName,
  deleteBackendApp,
  deleteBackendAppSync,
  ensureBackendEnabled,
  getAppBySlug,
  getBackendEnvKeys,
  type AppRow,
} from './backend-service.js';
import { getKubeConnection, KubeConnectionError } from './k8s-connection.js';
import { getK8sApi } from './k8s-client.js';
import { KubeconfigError } from './kubeconfig.js';
import { parseRuntimeConfig, parseVolumeConfig } from './k8s-templates.js';
import { buildImageRepo, isCiEnabled, readBuildConfig } from './ci-service.js';

const router = Router();

// GET /api/admin/users - List all users (admin only)
router.get('/users', requireAdmin, (req: Request, res: Response) => {
  const users = db.prepare(`
    SELECT id, email, created_at, is_admin,
           (SELECT COUNT(*) FROM apps WHERE user_id = users.id) as app_count,
           (SELECT COUNT(*) FROM apps WHERE user_id = users.id AND kind = 'backend') as backend_app_count,
           (SELECT COALESCE(SUM(v.bundle_size), 0)
            FROM apps a JOIN versions v ON v.id = a.active_version_id
            WHERE a.user_id = users.id) as disk_usage
    FROM users
    ORDER BY created_at DESC
  `).all() as any[];

  res.status(200).json({
    users: users.map(u => ({ ...u, created_at: toIsoUtc(u.created_at) })),
  });
});

// GET /api/admin/apps - List all apps from all users (admin only)
router.get('/apps', requireAdmin, (req: Request, res: Response) => {
  const apps = db.prepare(`
    SELECT 
      a.id,
      a.slug,
      a.title,
      a.created_at,
      a.active_version_id,
      a.active_deployment_id,
      a.kind,
      a.backend_status,
      a.node_port,
      a.runtime_config,
      a.volume_config,
      u.id as user_id,
      u.email as user_email,
      (SELECT COUNT(*) FROM versions WHERE app_id = a.id) as version_count,
      (SELECT COUNT(*) FROM deployments WHERE app_id = a.id) as deployment_count,
      (SELECT SUM(bundle_size) FROM versions WHERE app_id = a.id) as total_size
    FROM apps a
    JOIN users u ON u.id = a.user_id
    ORDER BY a.created_at DESC
  `).all() as any[];

  res.status(200).json({
    apps: apps.map(a => ({
      ...a,
      created_at: toIsoUtc(a.created_at),
      runtime_config: parseRuntimeConfig(a.runtime_config),
      volume_config: parseVolumeConfig(a.volume_config),
    })),
  });
});

// GET /api/admin/backend - Cluster info and allocated resources (admin only)
router.get('/backend', requireAdmin, async (req: Request, res: Response) => {
  if (!config.backend.enabled) {
    res.status(200).json({ enabled: false });
    return;
  }

  // Cluster connection info
  let cluster: { server: string; namespace: string; connected: boolean; error: string | null };
  try {
    const connection = getKubeConnection();
    cluster = {
      server: connection.server,
      namespace: config.backend.kubernetes.namespace,
      connected: true,
      error: null,
    };
  } catch (error) {
    const message = error instanceof KubeConnectionError || error instanceof KubeconfigError
      ? error.message
      : 'Kubernetes connection is not configured';
    cluster = {
      server: config.backend.kubernetes.apiUrl || '',
      namespace: config.backend.kubernetes.namespace,
      connected: false,
      error: message,
    };
  }

  // Allocated resources: sum of tier resources across all backend apps,
  // broken down by running vs total allocations.
  const backendApps = db.prepare(`
    SELECT a.runtime_config, a.backend_status
    FROM apps a
    WHERE a.kind = 'backend'
  `).all() as any[];

  let allocatedCpuMillicores = 0;
  let allocatedMemoryBytes = 0;
  let runningCpuMillicores = 0;
  let runningMemoryBytes = 0;
  for (const row of backendApps) {
    const runtime = parseRuntimeConfig(row.runtime_config);
    const tierName = (runtime?.tier ?? 'small') as BackendTier;
    // Guard against an unknown/corrupt tier: fall back to 'small' so a bad
    // config value doesn't crash the admin overview with a TypeError.
    const tier = config.backend.tiers[tierName] ?? config.backend.tiers.small;
    allocatedCpuMillicores += tier.cpuMillicores;
    allocatedMemoryBytes += tier.memoryBytes;
    if (row.backend_status === 'running') {
      runningCpuMillicores += tier.cpuMillicores;
      runningMemoryBytes += tier.memoryBytes;
    }
  }

  // Node resource usage from metrics-server + Node allocatable capacity.
  let nodes: Array<{
    name: string;
    internalIp: string;
    usageCpu: string;
    usageMemory: string;
    allocatableCpu: string;
    allocatableMemory: string;
  }> = [];
  if (cluster.connected) {
    try {
      const api = getK8sApi();
      nodes = await api.listNodeMetrics();
    } catch {
      // metrics-server or node listing may be unavailable; degrade gracefully.
      nodes = [];
    }
  }

  res.status(200).json({
    enabled: true,
    cluster,
    nodeIps: config.backend.nodeIps,
    tiers: config.backend.tiers,
    allocated: {
      cpuMillicores: allocatedCpuMillicores,
      memoryBytes: allocatedMemoryBytes,
      runningCpuMillicores,
      runningMemoryBytes,
      appCount: backendApps.length,
    },
    nodes,
  });
});

// GET /api/admin/apps/:slug/project-config - Read-only project config for any app (admin only)
router.get('/apps/:slug/project-config', requireAdmin, async (req: Request, res: Response) => {
  try {
    const { slug } = req.params;
    if (!/^[a-z][a-z0-9-]*$/.test(slug)) {
      res.status(404).json({ error: 'App not found' });
      return;
    }
    const app = getAppBySlug(slug);
    if (!app) {
      res.status(404).json({ error: 'App not found' });
      return;
    }

    // Static apps have no project config beyond the basic fields already in the list.
    if (app.kind !== 'backend') {
      res.status(200).json({
        kind: app.kind,
        slug: app.slug,
        title: app.title,
        isBackend: false,
      });
      return;
    }

    ensureBackendEnabled();
    const build = readBuildConfig(app);
    const runtime = parseRuntimeConfig(app.runtime_config);
    if (!runtime) {
      throw new BackendError(409, 'App runtime configuration is invalid');
    }
    const volume = parseVolumeConfig(app.volume_config);

    // Strip any credentials embedded in the Git URL for the admin view.
    let gitUrl = build.gitUrl;
    if (/^[a-z]+:\/\//i.test(gitUrl)) {
      try {
        const url = new URL(gitUrl);
        url.username = '';
        url.password = '';
        url.search = '';
        url.hash = '';
        gitUrl = url.toString();
      } catch {
        gitUrl = '[invalid repository URL]';
      }
    } else if (gitUrl) {
      gitUrl = gitUrl.replace(/^[^@]+@/, '').split(/[?#]/)[0];
    }

    const envNeedsConfirmation = app.env_confirmed !== 1;
    let envKeys: string[] = [];
    if (!envNeedsConfirmation) {
      try {
        envKeys = await getBackendEnvKeys(app.id);
      } catch {
        envKeys = [];
      }
    }

    const tier = config.backend.tiers[runtime.tier];

    res.set('Cache-Control', 'no-store');
    res.status(200).json({
      kind: app.kind,
      slug: app.slug,
      title: app.title,
      isBackend: true,
      source: {
        gitUrl,
        gitBranch: build.gitBranch,
        dockerfilePath: build.dockerfilePath,
        gitUsername: app.git_username || '',
        gitPasswordConfigured: Boolean(app.git_secret),
      },
      runtime: {
        port: runtime.port,
        healthPath: runtime.healthPath,
        tier: runtime.tier,
        cpu: tier.cpu,
        memory: tier.memory,
      },
      env: {
        keys: envKeys,
        needsConfirmation: envNeedsConfirmation,
        secretName: backendEnvSecretName(app),
      },
      volume,
      build: {
        enabled: isCiEnabled(),
        imageRepo: buildImageRepo(app.slug),
        ciStatus: app.ci_status,
        ciBuildUrl: app.ci_build_url,
        ciError: app.ci_error,
      },
      projectConfigRevision: app.project_config_revision ?? 0,
    });
  } catch (error) {
    if (error instanceof BackendError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    if (error instanceof KubeConnectionError || error instanceof KubeconfigError) {
      res.status(503).json({ error: error.message });
      return;
    }
    console.error('Admin project config error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/admin/apps/:slug - Delete any app and its site files (admin only)
router.delete('/apps/:slug', requireAdmin, async (req: Request, res: Response) => {
  try {
    const { slug } = req.params;

    if (!/^[a-z][a-z0-9-]*$/.test(slug)) {
      res.status(404).json({ error: 'App not found' });
      return;
    }

    const app = db.prepare('SELECT * FROM apps WHERE slug = ?').get(slug) as any;
    if (!app) {
      res.status(404).json({ error: 'App not found' });
      return;
    }

    if (app.kind === 'backend') {
      deleteBackendApp(app.id);
      res.status(202).json({ message: 'Deletion scheduled' });
      return;
    }

    db.prepare('DELETE FROM apps WHERE id = ?').run(app.id);

    // Versions cascade via foreign key; also remove the published site files.
    fs.rmSync(path.resolve(config.sites.root, slug), { recursive: true, force: true });

    res.status(200).json({ message: 'App deleted successfully' });
  } catch (error) {
    if (error instanceof BackendError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error('Admin delete app error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/admin/users/:id - Delete a user and all their apps (admin only)
router.delete('/users/:id', requireAdmin, async (req: Request, res: Response) => {
  try {
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId) || userId <= 0) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as any;
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    if (user.id === req.user!.userId) {
      res.status(400).json({ error: 'Cannot delete your own account' });
      return;
    }

    const apps = db.prepare('SELECT id, slug, kind FROM apps WHERE user_id = ?').all(userId) as any[];

    // Backend apps must release their Kubernetes resources before the rows
    // disappear (deleteBackendAppSync reads the app row). Run the independent
    // cleanups in parallel and wrap each so one failure doesn't abort the rest
    // or leave the user undeletable.
    const backendApps = apps.filter(item => item.kind === 'backend');
    await Promise.all(backendApps.map(app =>
      deleteBackendAppSync(app.id).catch(error => {
        console.error(`Admin delete user: K8s cleanup for app ${app.id} failed:`, error);
      }),
    ));

    const staticApps = db
      .prepare(`SELECT slug FROM apps WHERE user_id = ? AND kind = 'static'`)
      .all(userId) as any[];

    // Delete the user (apps/versions cascade) in a transaction. If this throws,
    // K8s resources are already gone but DB rows remain — the least-bad
    // inconsistency, and surfaced to the caller as a 500.
    db.transaction(() => {
      db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    })();

    // Apps and versions cascade via foreign keys; remove each static app's site
    // files. Use async rm to avoid blocking the event loop on large dirs.
    await Promise.all(staticApps.map(app =>
      fsPromises.rm(path.resolve(config.sites.root, app.slug), { recursive: true, force: true })
        .catch(error => {
          console.error(`Admin delete user: site cleanup for ${app.slug} failed:`, error);
        }),
    ));

    res.status(200).json({ message: 'User deleted successfully' });
  } catch (error) {
    if (error instanceof BackendError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error('Admin delete user error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/admin/stats - Get system statistics (admin only)
router.get('/stats', requireAdmin, async (req: Request, res: Response) => {
  try {
    const userCount = (db.prepare('SELECT COUNT(*) as count FROM users').get() as any).count;
    const appCount = (db.prepare('SELECT COUNT(*) as count FROM apps').get() as any).count;
    const versionCount = (db.prepare('SELECT COUNT(*) as count FROM versions').get() as any).count;
    const totalDiskUsage = (db
      .prepare(
        `SELECT COALESCE(SUM(v.bundle_size), 0) as total
         FROM apps a JOIN versions v ON v.app_id = a.id`
      )
      .get() as any).total;
    const nginxActive = await getNginxActiveConnections(config.nginx.statusUrl);

    res.status(200).json({
      users: userCount,
      apps: appCount,
      versions: versionCount,
      totalDiskUsage,
      diskQuotaTotal: config.quota.maxDiskBytesTotal,
      diskQuotaPerUser: config.quota.maxDiskBytesPerUser,
      nginxActive,
    });
  } catch (error) {
    console.error('Admin stats error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export { router as adminRouter };
