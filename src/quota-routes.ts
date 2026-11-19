import { Router, Request, Response } from 'express';
import { db } from './db.js';
import { requireAuth } from './auth.js';
import { config } from './config.js';
import { getBackendUsage } from './backend-service.js';

const router = Router();

// GET /api/quota - Get current quota usage
router.get('/', requireAuth, (req: Request, res: Response) => {
  try {
    // Get app count for current user
    const appCount = db
      .prepare('SELECT COUNT(*) as count FROM apps WHERE user_id = ?')
      .get(req.user!.userId) as { count: number };

    // Get disk usage of this user's current app versions
    const diskUsage = db
      .prepare(
        `SELECT COALESCE(SUM(v.bundle_size), 0) as total
         FROM apps a JOIN versions v ON v.id = a.active_version_id
         WHERE a.user_id = ?`
      )
      .get(req.user!.userId) as { total: number };

    const backendUsage = getBackendUsage(req.user!.userId);

    res.status(200).json({
      apps: {
        used: appCount.count,
        limit: config.quota.maxAppsPerUser,
      },
      disk: {
        used: diskUsage.total,
        limit: config.quota.maxDiskBytesPerUser,
      },
      backend: {
        enabled: config.backend.enabled,
        apps: {
          used: backendUsage.appCount,
          limit: config.backend.quota.maxAppsPerUser,
        },
        cpu: {
          used: backendUsage.cpuMillicores,
          limit: config.backend.quota.maxCpuMillicores,
        },
        memory: {
          used: backendUsage.memoryBytes,
          limit: config.backend.quota.maxMemoryBytes,
        },
        storage: {
          used: backendUsage.storageGi,
          limit: config.backend.quota.maxStorageGiPerUser,
        },
      },
    });
  } catch (error) {
    console.error('Get quota error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export { router as quotaRouter };
