import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { db } from './db.js';
import { requireAuth } from './auth.js';
import { config } from './config.js';
import { toIsoUtc } from './time.js';

const router = Router();

function serializeApp(app: any) {
  return {
    id: app.id,
    userId: app.user_id,
    slug: app.slug,
    title: app.title,
    siteUrl: `https://${app.slug}.${config.domains.site}`,
    activeVersionId: app.active_version_id,
    createdAt: toIsoUtc(app.created_at),
  };
}

// GET /api/apps/config - Return site domain
router.get('/config', (_req: Request, res: Response) => {
  res.json({
    siteDomain: config.domains.site,
  });
});

// Validate slug format
function isValidSlug(slug: string): boolean {
  const slugRegex = /^[a-z][a-z0-9-]*$/;
  return slugRegex.test(slug);
}

// POST /api/apps - Create new app
router.post('/', requireAuth, (req: Request, res: Response) => {
  try {
    const { slug, title } = req.body;

    // Validate input
    if (!slug || !title) {
      res.status(400).json({ error: 'Slug and title are required' });
      return;
    }

    // Validate slug format
    if (!isValidSlug(slug)) {
      res.status(400).json({ 
        error: 'Invalid slug format. Must start with letter, contain only lowercase letters, numbers, and hyphens' 
      });
      return;
    }

    // Check quota
    const appCount = db.prepare('SELECT COUNT(*) as count FROM apps WHERE user_id = ?').get(req.user!.userId) as any;
    if (appCount.count >= config.quota.maxAppsPerUser) {
      res.status(403).json({ error: 'App quota exceeded' });
      return;
    }

    // Check if slug is already taken
    const existingApp = db.prepare('SELECT id FROM apps WHERE slug = ?').get(slug);

    if (existingApp) {
      res.status(409).json({ error: 'Slug already taken' });
      return;
    }

    // Create app. The pre-check for slug uniqueness is a TOCTOU race; rely on
    // the UNIQUE constraint and translate a constraint violation into 409.
    let result;
    try {
      result = db
        .prepare('INSERT INTO apps (user_id, slug, title) VALUES (?, ?, ?)')
        .run(req.user!.userId, slug, title);
    } catch (e: any) {
      if (e && (e.code === 'SQLITE_CONSTRAINT' || /UNIQUE constraint failed: apps\.slug/i.test(e.message))) {
        res.status(409).json({ error: 'Slug already taken' });
        return;
      }
      throw e;
    }

    const appId = result.lastInsertRowid as number;
    const app = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;

    res.status(201).json({ app: serializeApp(app) });
  } catch (error) {
    console.error('Create app error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/apps - List user apps
router.get('/', requireAuth, (req: Request, res: Response) => {
  try {
    const apps = db
      .prepare('SELECT * FROM apps WHERE user_id = ? ORDER BY created_at DESC')
      .all(req.user!.userId) as any[];

    res.status(200).json({ apps: apps.map(serializeApp) });
  } catch (error) {
    console.error('List apps error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PATCH /api/apps/:slug - Update title and/or rename slug
router.patch('/:slug', requireAuth, (req: Request, res: Response) => {
  try {
    const { slug } = req.params;
    const { slug: newSlug, title: newTitle } = req.body;

    const app = db.prepare('SELECT * FROM apps WHERE slug = ?').get(slug) as any;
    if (!app) {
      res.status(404).json({ error: 'App not found' });
      return;
    }

    if (app.user_id !== req.user!.userId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const updates: string[] = [];
    const params: unknown[] = [];
    let movedDir = false;
    let rollbackRename: (() => void) | null = null;
    const oldDir = path.resolve(config.sites.root, app.slug);

    if (newSlug !== undefined) {
      if (typeof newSlug !== 'string' || !isValidSlug(newSlug)) {
        res.status(400).json({
          error: 'Invalid slug format. Must start with letter, contain only lowercase letters, numbers, and hyphens'
        });
        return;
      }

      if (newSlug !== app.slug) {
        const existingApp = db.prepare('SELECT id FROM apps WHERE slug = ?').get(newSlug);
        if (existingApp) {
          res.status(409).json({ error: 'Slug already taken' });
          return;
        }

        const newDir = path.resolve(config.sites.root, newSlug);
        if (fs.existsSync(newDir)) {
          res.status(409).json({ error: 'Slug already taken' });
          return;
        }

        if (fs.existsSync(oldDir)) {
          fs.renameSync(oldDir, newDir);
          movedDir = true;

          // The current symlink is absolute and points into the old path; retarget it.
          // Capture the previous target so the rollback path can restore it.
          const currentLink = path.join(newDir, 'current');
          let previousTarget: string | null = null;
          let retargeted = false;
          try {
            previousTarget = fs.readlinkSync(currentLink);
            if (previousTarget.startsWith(oldDir + path.sep)) {
              fs.unlinkSync(currentLink);
              fs.symlinkSync(newDir + previousTarget.slice(oldDir.length), currentLink, 'dir');
              retargeted = true;
            }
          } catch (e) {
            // No current link (app never published)
          }

          // Rollback helper: undo both the rename and the symlink retarget
          // so a DB failure doesn't leave a broken symlink pointing into the
          // (restored) old directory path.
          rollbackRename = () => {
            try {
              if (retargeted && previousTarget !== null) {
                fs.unlinkSync(currentLink);
                fs.symlinkSync(previousTarget, currentLink, 'dir');
              }
            } catch (e) {
              // best-effort
            }
            fs.renameSync(newDir, oldDir);
          };
        }

        updates.push('slug = ?');
        params.push(newSlug);
      }
    }

    if (newTitle !== undefined) {
      if (typeof newTitle !== 'string' || !newTitle.trim()) {
        if (rollbackRename) rollbackRename();
        movedDir = false;
        res.status(400).json({ error: 'Title is required' });
        return;
      }
      updates.push('title = ?');
      params.push(newTitle);
    }

    if (updates.length === 0) {
      res.status(400).json({ error: 'Nothing to update' });
      return;
    }

    params.push(app.id);
    try {
      db.prepare(`UPDATE apps SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    } catch (e: any) {
      if (rollbackRename) rollbackRename();
      if (e && (e.code === 'SQLITE_CONSTRAINT' || /UNIQUE constraint failed: apps\.slug/i.test(e.message))) {
        res.status(409).json({ error: 'Slug already taken' });
        return;
      }
      throw e;
    }

    const updated = db.prepare('SELECT * FROM apps WHERE id = ?').get(app.id) as any;
    res.status(200).json({ app: serializeApp(updated) });
  } catch (error) {
    console.error('Update app error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/apps/:slug - Delete app
router.delete('/:slug', requireAuth, (req: Request, res: Response) => {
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

    // Delete app (versions cascade via foreign key)
    db.prepare('DELETE FROM apps WHERE id = ?').run(app.id);

    // Remove the static site directory (versions + current symlink) so the
    // files don't linger on disk after the DB row is gone. Best-effort: a
    // failure here shouldn't block the deletion response.
    try {
      fs.rmSync(path.resolve(config.sites.root, slug), { recursive: true, force: true });
    } catch (error) {
      console.error(`Delete app: site cleanup for ${slug} failed:`, error);
    }

    res.status(200).json({ message: 'App deleted successfully' });
  } catch (error) {
    console.error('Delete app error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export { router as appsRouter };
