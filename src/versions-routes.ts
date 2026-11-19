import { Router, Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { db } from './db.js';
import { requireAuth } from './auth.js';
import { validateZip, extractZip } from './zip-validator.js';
import { config } from './config.js';
import { toIsoUtc } from './time.js';
import { BackendError, requestRollback } from './backend-service.js';

const router = Router();

// Configure multer for file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.upload.maxZipSize,
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/zip' || file.originalname.endsWith('.zip')) {
      cb(null, true);
    } else {
      cb(new Error('Only zip files are allowed'));
    }
  },
});

// POST /api/apps/:slug/versions - Upload and publish new version
router.post('/:slug/versions', requireAuth, (req: Request, res: Response) => {
  upload.single('bundle')(req, res, (err: any) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(400).json({ error: 'File too large' });
        return;
      }
      if (err.message === 'Only zip files are allowed') {
        res.status(400).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Upload error' });
      return;
    }

    try {
      const { slug } = req.params;

      if (!req.file) {
        res.status(400).json({ error: 'No file uploaded' });
        return;
      }

      // Find app
      const app = db.prepare('SELECT * FROM apps WHERE slug = ?').get(slug) as any;
      
      if (!app) {
        res.status(404).json({ error: 'App not found' });
        return;
      }

      // Check ownership
      if (app.user_id !== req.user!.userId) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }

      if (app.kind === 'backend') {
        res.status(409).json({ error: 'Static versions are not available for backend apps' });
        return;
      }

      // Validate zip
      const validationResult = validateZip(req.file.buffer);
      if (!validationResult.valid) {
        res.status(400).json({ error: validationResult.error });
        return;
      }

      // Check disk quota. Sum bundle_size across ALL versions belonging to the
      // user's apps (not just the active one) so historical versions stored on
      // disk are counted — otherwise users could upload unlimited non-active
      // versions without hitting the quota.
      const userDisk = db
        .prepare(
          `SELECT COALESCE(SUM(v.bundle_size), 0) as total
           FROM apps a JOIN versions v ON v.app_id = a.id
           WHERE a.user_id = ?`
        )
        .get(req.user!.userId) as any;
      const totalDisk = db
        .prepare(
          `SELECT COALESCE(SUM(v.bundle_size), 0) as total
           FROM apps a JOIN versions v ON v.app_id = a.id`
        )
        .get() as any;
      const replacedSize = app.active_version_id
        ? (db.prepare('SELECT bundle_size FROM versions WHERE id = ?').get(app.active_version_id) as any).bundle_size
        : 0;
      const newSize = validationResult.totalSize!;
      if (userDisk.total - replacedSize + newSize > config.quota.maxDiskBytesPerUser) {
        res.status(403).json({ error: 'User disk quota exceeded' });
        return;
      }
      if (totalDisk.total - replacedSize + newSize > config.quota.maxDiskBytesTotal) {
        res.status(403).json({ error: 'System disk quota exceeded' });
        return;
      }

      // Get next version number
      const maxVersion = db.prepare('SELECT MAX(version_number) as max FROM versions WHERE app_id = ?').get(app.id) as any;
      const nextVersion = (maxVersion.max || 0) + 1;

      // Create version directory
      const versionDir = path.resolve(config.sites.root, slug, 'versions', String(nextVersion));
      fs.mkdirSync(versionDir, { recursive: true });

      // Extract zip to version directory. On failure extractZip cleans up the
      // directory it was given, so no orphaned partial files are left behind.
      extractZip(req.file.buffer, versionDir);

      // Persist the DB state (version INSERT + active_version_id UPDATE) in a
      // single transaction BEFORE swapping the symlink. If the transaction
      // fails, the extracted directory is orphaned but the DB and symlink
      // remain consistent with the previous active version.
      const versionId = db.transaction(() => {
        const result = db
          .prepare('INSERT INTO versions (app_id, version_number, bundle_size) VALUES (?, ?, ?)')
          .run(app.id, nextVersion, validationResult.totalSize);
        const id = result.lastInsertRowid as number;
        db.prepare('UPDATE apps SET active_version_id = ? WHERE id = ?').run(id, app.id);
        return id;
      })();

      // Atomic symlink swap: create the new link under a temp name, then rename
      // over the 'current' link. rename is atomic on POSIX, so the app never
      // has a missing current symlink even if the process crashes mid-swap.
      const currentLink = path.resolve(config.sites.root, slug, 'current');
      const tmpLink = `${currentLink}.tmp-${process.pid}-${Date.now()}`;
      fs.symlinkSync(versionDir, tmpLink, 'dir');
      fs.renameSync(tmpLink, currentLink);

      // Read back the stored timestamp so the response matches the DB value.
      const stored = db.prepare('SELECT created_at FROM versions WHERE id = ?').get(versionId) as
        | { created_at: string }
        | undefined;

      res.status(201).json({
        version: {
          id: versionId,
          appId: app.id,
          versionNumber: nextVersion,
          bundleSize: validationResult.totalSize,
          createdAt: toIsoUtc(stored?.created_at) ?? new Date().toISOString(),
        },
      });
    } catch (error) {
      console.error('Upload version error:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });
});

// GET /api/apps/:slug/versions - List versions
router.get('/:slug/versions', requireAuth, (req: Request, res: Response) => {
  try {
    const { slug } = req.params;

    // Find app
    const app = db.prepare('SELECT * FROM apps WHERE slug = ?').get(slug) as any;
    
    if (!app) {
      res.status(404).json({ error: 'App not found' });
      return;
    }

    // Check ownership
    if (app.user_id !== req.user!.userId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    if (app.kind === 'backend') {
      res.status(409).json({ error: 'Static versions are not available for backend apps' });
      return;
    }

    // Get versions
    const versions = db
      .prepare('SELECT * FROM versions WHERE app_id = ? ORDER BY version_number DESC')
      .all(app.id) as any[];

    res.status(200).json({
      versions: versions.map(v => ({
        id: v.id,
        appId: v.app_id,
        versionNumber: v.version_number,
        bundleSize: v.bundle_size,
        createdAt: toIsoUtc(v.created_at),
      })),
    });
  } catch (error) {
    console.error('List versions error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/apps/:slug/rollback - Rollback a static version or a backend deployment
router.post('/:slug/rollback', requireAuth, (req: Request, res: Response) => {
  try {
    const { slug } = req.params;

    // Find app
    const app = db.prepare('SELECT * FROM apps WHERE slug = ?').get(slug) as any;
    
    if (!app) {
      res.status(404).json({ error: 'App not found' });
      return;
    }

    // Check ownership
    if (app.user_id !== req.user!.userId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    if (app.kind === 'backend') {
      const deploymentNumber = Number(req.body?.deploymentNumber);
      if (!Number.isInteger(deploymentNumber) || deploymentNumber <= 0) {
        res.status(400).json({ error: 'deploymentNumber is required for backend apps' });
        return;
      }
      try {
        const result = requestRollback(app.id, deploymentNumber, req.user!.userId);
        res.status(202).json({ deploymentId: result.deploymentId });
      } catch (error) {
        if (error instanceof BackendError) {
          res.status(error.status).json({ error: error.message });
          return;
        }
        throw error;
      }
      return;
    }

    const { versionNumber } = req.body ?? {};
    if (!Number.isInteger(versionNumber) || versionNumber <= 0) {
      res.status(400).json({ error: 'A valid version number is required' });
      return;
    }

    // Find the version
    const version = db
      .prepare('SELECT * FROM versions WHERE app_id = ? AND version_number = ?')
      .get(app.id, versionNumber) as any;

    if (!version) {
      res.status(404).json({ error: 'Version not found' });
      return;
    }

    // Check if already active
    if (app.active_version_id === version.id) {
      res.status(200).json({ message: 'Version is already active', version: { id: version.id, versionNumber: version.version_number } });
      return;
    }

    // Update current symlink
    const versionDir = path.resolve(config.sites.root, slug, 'versions', String(versionNumber));
    const currentLink = path.resolve(config.sites.root, slug, 'current');

    // Verify the version's files still exist on disk. A GC pass or manual
    // deletion could have removed them; creating a symlink to a missing
    // directory would produce a dangling link and 404s for the app.
    if (!fs.existsSync(versionDir)) {
      res.status(409).json({ error: 'Version files no longer exist on disk' });
      return;
    }

    // Atomic symlink swap: create the new link under a temp name, then rename
    // over the current link. rename is atomic on POSIX, so the app never has a
    // missing 'current' symlink even if the process crashes mid-swap.
    const tmpLink = `${currentLink}.tmp-${process.pid}-${Date.now()}`;
    fs.symlinkSync(versionDir, tmpLink, 'dir');
    fs.renameSync(tmpLink, currentLink);

    // Update app's active version AFTER the symlink swap succeeds. If the DB
    // update throws, the symlink points at the new version but the DB still
    // references the old one — a degraded but recoverable state (re-running
    // rollback fixes it). Doing the DB first would risk a broken symlink on a
    // crash between the UPDATE and the swap.
    db.prepare('UPDATE apps SET active_version_id = ? WHERE id = ?').run(version.id, app.id);

    res.status(200).json({
      message: 'Rolled back successfully',
      version: {
        id: version.id,
        appId: version.app_id,
        versionNumber: version.version_number,
        bundleSize: version.bundle_size,
        createdAt: toIsoUtc(version.created_at),
      },
    });
  } catch (error) {
    console.error('Rollback error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export { router as versionsRouter };
