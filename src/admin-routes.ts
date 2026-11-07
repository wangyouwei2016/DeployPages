import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { db } from './db.js';
import { requireAdmin } from './auth.js';
import { config } from './config.js';
import { getNginxActiveConnections } from './nginx-status.js';
import { toIsoUtc } from './time.js';
import {
  BackendError,
  deleteBackendApp,
  getBackendUsage,
} from './backend-service.js';
import { parseRuntimeConfig } from './k8s-templates.js';
import { serializeDeployment } from './backend-routes.js';

const router = Router();

// GET /api/admin/users - List all users (admin only)
router.get('/users', requireAdmin, (req: Request, res: Response) => {
  const users = db.prepare(`
    SELECT id, email, created_at, is_admin, can_deploy_backend,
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
      a.kind,
      a.backend_status,
      a.node_port,
      u.id as user_id,
      u.email as user_email,
      (SELECT COUNT(*) FROM versions WHERE app_id = a.id) as version_count,
      (SELECT SUM(bundle_size) FROM versions WHERE app_id = a.id) as total_size
    FROM apps a
    JOIN users u ON u.id = a.user_id
    ORDER BY a.created_at DESC
  `).all() as any[];

  res.status(200).json({
    apps: apps.map(a => ({ ...a, created_at: toIsoUtc(a.created_at) })),
  });
});

// GET /api/admin/backend - NodePort usage, failures and per-user quotas (admin only)
router.get('/backend', requireAdmin, (req: Request, res: Response) => {
  const apps = db.prepare(`
    SELECT a.*, u.email as user_email
    FROM apps a JOIN users u ON u.id = a.user_id
    WHERE a.kind = 'backend'
    ORDER BY a.created_at DESC
  `).all() as any[];

  const failedDeployments = db.prepare(`
    SELECT d.*, a.slug, u.email as user_email
    FROM deployments d
    JOIN apps a ON a.id = d.app_id
    JOIN users u ON u.id = a.user_id
    WHERE d.status = 'failed'
    ORDER BY d.created_at DESC
    LIMIT 20
  `).all() as any[];

  const pilotUsers = db.prepare(`
    SELECT id, email, can_deploy_backend FROM users
    WHERE can_deploy_backend = 1
       OR id IN (SELECT user_id FROM apps WHERE kind = 'backend')
    ORDER BY email
  `).all() as any[];

  res.status(200).json({
    enabled: config.backend.enabled,
    nodePort: {
      range: config.backend.nodePort,
      used: apps.map(a => a.node_port).filter((port): port is number => typeof port === 'number'),
    },
    quota: config.backend.quota,
    apps: apps.map(a => ({
      id: a.id,
      slug: a.slug,
      title: a.title,
      userId: a.user_id,
      userEmail: a.user_email,
      desiredState: a.desired_state,
      backendStatus: a.backend_status,
      nodePort: a.node_port,
      runtimeConfig: parseRuntimeConfig(a.runtime_config),
      activeDeploymentId: a.active_deployment_id,
      createdAt: toIsoUtc(a.created_at),
    })),
    failedDeployments: failedDeployments.map(row => ({
      ...serializeDeployment(row),
      slug: row.slug,
      userEmail: row.user_email,
      createdAt: toIsoUtc(row.created_at),
    })),
    users: pilotUsers.map(user => ({
      id: user.id,
      email: user.email,
      canDeployBackend: user.can_deploy_backend === 1,
      usage: getBackendUsage(user.id),
    })),
  });
});

// PUT /api/admin/users/:id/backend-pilot - Grant or revoke backend pilot access (admin only)
router.put('/users/:id/backend-pilot', requireAdmin, (req: Request, res: Response) => {
  const userId = Number(req.params.id);
  if (!Number.isInteger(userId) || userId <= 0) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  if (typeof req.body?.enabled !== 'boolean') {
    res.status(400).json({ error: 'enabled must be a boolean' });
    return;
  }

  db.prepare('UPDATE users SET can_deploy_backend = ? WHERE id = ?').run(
    req.body.enabled ? 1 : 0,
    userId,
  );
  res.status(200).json({ id: userId, canDeployBackend: req.body.enabled });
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
      await deleteBackendApp(app.id);
      res.status(200).json({ message: 'App deleted successfully' });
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

    // Backend apps must release their Kubernetes resources before the rows disappear.
    for (const app of apps.filter(item => item.kind === 'backend')) {
      await deleteBackendApp(app.id);
    }

    const staticApps = db
      .prepare(`SELECT slug FROM apps WHERE user_id = ? AND kind = 'static'`)
      .all(userId) as any[];

    db.prepare('DELETE FROM users WHERE id = ?').run(userId);

    // Apps and versions cascade via foreign keys; remove each static app's site files.
    for (const app of staticApps) {
      fs.rmSync(path.resolve(config.sites.root, app.slug), { recursive: true, force: true });
    }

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
  const userCount = (db.prepare('SELECT COUNT(*) as count FROM users').get() as any).count;
  const appCount = (db.prepare('SELECT COUNT(*) as count FROM apps').get() as any).count;
  const versionCount = (db.prepare('SELECT COUNT(*) as count FROM versions').get() as any).count;
  const totalDiskUsage = (db
    .prepare(
      `SELECT COALESCE(SUM(v.bundle_size), 0) as total
       FROM apps a JOIN versions v ON v.id = a.active_version_id`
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
});

export { router as adminRouter };
