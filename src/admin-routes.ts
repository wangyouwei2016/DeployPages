import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { promises as fsPromises } from 'fs';
import { db } from './db.js';
import { requireAdmin } from './auth.js';
import { config } from './config.js';
import { getNginxActiveConnections } from './nginx-status.js';
import { toIsoUtc } from './time.js';

const router = Router();

// GET /api/admin/users - List all users (admin only)
router.get('/users', requireAdmin, (req: Request, res: Response) => {
  const users = db.prepare(`
    SELECT id, email, created_at, is_admin,
           (SELECT COUNT(*) FROM apps WHERE user_id = users.id) as app_count,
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
      u.id as user_id,
      u.email as user_email,
      (SELECT COUNT(*) FROM versions WHERE app_id = a.id) as version_count,
      (SELECT SUM(bundle_size) FROM versions WHERE app_id = a.id) as total_size
    FROM apps a
    JOIN users u ON u.id = a.user_id
    ORDER BY a.created_at DESC
  `).all() as any[];

  res.status(200).json({
    apps: apps.map(a => ({
      ...a,
      created_at: toIsoUtc(a.created_at),
    })),
  });
});

// DELETE /api/admin/apps/:slug - Delete any app and its site files (admin only)
router.delete('/apps/:slug', requireAdmin, (req: Request, res: Response) => {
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

    db.prepare('DELETE FROM apps WHERE id = ?').run(app.id);

    // Versions cascade via foreign key; also remove the published site files.
    fs.rmSync(path.resolve(config.sites.root, slug), { recursive: true, force: true });

    res.status(200).json({ message: 'App deleted successfully' });
  } catch (error) {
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

    const apps = db.prepare('SELECT slug FROM apps WHERE user_id = ?').all(userId) as any[];

    db.transaction(() => {
      db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    })();

    // Apps and versions cascade via foreign keys; remove each app's site
    // files. Use async rm to avoid blocking the event loop on large dirs.
    await Promise.all(apps.map(app =>
      fsPromises.rm(path.resolve(config.sites.root, app.slug), { recursive: true, force: true })
        .catch(error => {
          console.error(`Admin delete user: site cleanup for ${app.slug} failed:`, error);
        }),
    ));

    res.status(200).json({ message: 'User deleted successfully' });
  } catch (error) {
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
