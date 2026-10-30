import { Router, Request, Response } from 'express';
import { db } from './db.js';
import { requireAuth } from './auth.js';
import { config } from './config.js';
import { toIsoUtc } from './time.js';

const router = Router();

// GET /api/apps/config - Return site domain for URL display
router.get('/config', (req: Request, res: Response) => {
  res.json({ siteDomain: config.domains.site });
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

    // Check if slug is already taken (in apps or reserved_slugs)
    const existingApp = db.prepare('SELECT id FROM apps WHERE slug = ?').get(slug);
    const reservedSlug = db.prepare('SELECT slug FROM reserved_slugs WHERE slug = ?').get(slug);
    
    if (existingApp || reservedSlug) {
      res.status(409).json({ error: 'Slug already taken' });
      return;
    }

    // Create app
    const result = db
      .prepare('INSERT INTO apps (user_id, slug, title) VALUES (?, ?, ?)')
      .run(req.user!.userId, slug, title);

    const appId = result.lastInsertRowid as number;
    const app = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;

    res.status(201).json({
      app: {
        id: app.id,
        userId: app.user_id,
        slug: app.slug,
        title: app.title,
        activeVersionId: app.active_version_id,
        createdAt: toIsoUtc(app.created_at),
      },
    });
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

    res.status(200).json({
      apps: apps.map(app => ({
        id: app.id,
        userId: app.user_id,
        slug: app.slug,
        title: app.title,
        activeVersionId: app.active_version_id,
        createdAt: toIsoUtc(app.created_at),
      })),
    });
  } catch (error) {
    console.error('List apps error:', error);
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

    // Delete app
    db.prepare('DELETE FROM apps WHERE id = ?').run(app.id);

    // Reserve slug
    db.prepare('INSERT INTO reserved_slugs (slug) VALUES (?)').run(slug);

    res.status(200).json({ message: 'App deleted successfully' });
  } catch (error) {
    console.error('Delete app error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export { router as appsRouter };
