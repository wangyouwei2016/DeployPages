import { Router, Request, Response } from 'express';
import { db } from './db.js';
import { requireAuth } from './auth.js';
import { config } from './config.js';

const router = Router();

// GET /api/quota - Get current quota usage
router.get('/', requireAuth, (req: Request, res: Response) => {
  try {
    // Get app count for current user
    const appCount = db
      .prepare('SELECT COUNT(*) as count FROM apps WHERE user_id = ?')
      .get(req.user!.userId) as any;

    // Get total disk usage (global)
    const diskUsage = db
      .prepare('SELECT COALESCE(SUM(bundle_size), 0) as total FROM versions')
      .get() as any;

    res.status(200).json({
      apps: {
        used: appCount.count,
        limit: config.quota.maxAppsPerUser,
      },
      disk: {
        used: diskUsage.total,
        limit: config.quota.maxDiskBytes,
      },
    });
  } catch (error) {
    console.error('Get quota error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export { router as quotaRouter };
