import { Router, Request, Response } from 'express';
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
    apps: apps.map(a => ({ ...a, created_at: toIsoUtc(a.created_at) })),
  });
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
