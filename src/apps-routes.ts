import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { db } from './db.js';
import { requireAuth } from './auth.js';
import { config } from './config.js';
import { toIsoUtc } from './time.js';
import {
  BackendError,
  assertBackendCreationAllowed,
  deleteBackendApp,
  validateRuntimeInput,
  writeBackendEnv,
  withAppConfigurationLock,
} from './backend-service.js';
import { parseRuntimeConfig, parseVolumeConfig } from './k8s-templates.js';
import { isCiEnabled } from './ci-service.js';
import { publishSummary } from './publish-progress.js';

const router = Router();

const activeDeploymentNumberStmt = db.prepare(
  'SELECT deployment_number AS n FROM deployments WHERE id = ?',
);

function serializeApp(app: any) {
  const activeDeploymentNumber = app.active_deployment_id
    ? (activeDeploymentNumberStmt.get(app.active_deployment_id) as { n: number } | undefined)?.n ?? null
    : null;
  return {
    id: app.id,
    appIdentity: app.app_identity ?? null,
    userId: app.user_id,
    slug: app.slug,
    title: app.title,
    kind: app.kind,
    desiredState: app.desired_state,
    backendStatus: app.backend_status,
    activeDeploymentId: app.active_deployment_id,
    activeDeploymentNumber,
    nodePort: app.node_port,
    runtimeConfig: parseRuntimeConfig(app.runtime_config),
    hasPersistentStorage: parseVolumeConfig(app.volume_config)?.enabled === true,
    siteUrl: `https://${app.slug}.${config.domains.site}`,
    activeVersionId: app.active_version_id,
    ciStatus: app.ci_status ?? 'idle',
    ciBuildUrl: app.ci_build_url ?? null,
    ciError: app.ci_error ?? null,
    gitConfigured: Boolean(app.git_url),
    ...(app.kind === 'backend' ? { publishSummary: publishSummary(app.publish_progress) } : {}),
    createdAt: toIsoUtc(app.created_at),
  };
}

// GET /api/apps/config - Return site domain and backend capabilities
router.get('/config', (req: Request, res: Response) => {
  res.json({
    siteDomain: config.domains.site,
    backendEnabled: config.backend.enabled,
    backendTiers: config.backend.enabled ? Object.keys(config.backend.tiers) : [],
    backendTierConfig: config.backend.enabled ? config.backend.tiers : {},
    backendBuildEnabled: config.backend.enabled && isCiEnabled(),
  });
});

// Validate slug format
function isValidSlug(slug: string): boolean {
  const slugRegex = /^[a-z][a-z0-9-]*$/;
  return slugRegex.test(slug);
}

// POST /api/apps - Create new app
router.post('/', requireAuth, async (req: Request, res: Response) => {
  try {
    const { slug, title } = req.body;
    const kind = req.body.kind === undefined ? 'static' : req.body.kind;

    // Validate input
    if (!slug || !title) {
      res.status(400).json({ error: 'Slug and title are required' });
      return;
    }

    if (kind !== 'static' && kind !== 'backend') {
      res.status(400).json({ error: 'Kind must be static or backend' });
      return;
    }

    // Validate slug format
    if (!isValidSlug(slug)) {
      res.status(400).json({ 
        error: 'Invalid slug format. Must start with letter, contain only lowercase letters, numbers, and hyphens' 
      });
      return;
    }

    let runtimeConfig = null;
    if (kind === 'backend') {
      if (!config.backend.enabled) {
        res.status(403).json({ error: 'Backend apps are not enabled on this server' });
        return;
      }
      const source = req.body.runtimeConfig ?? {};
      runtimeConfig = validateRuntimeInput({
        port: source.port ?? 8080,
        healthPath: source.healthPath ?? '/',
        tier: req.body.tier ?? source.tier ?? 'small',
      });
      assertBackendCreationAllowed(req.user!.userId, runtimeConfig.tier);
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
        .prepare('INSERT INTO apps (user_id, slug, title, kind, runtime_config, app_identity, env_confirmed) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          req.user!.userId,
          slug,
          title,
          kind,
          runtimeConfig ? JSON.stringify(runtimeConfig) : null,
          kind === 'backend' ? randomUUID() : null,
          kind === 'backend' ? 1 : 0,
        );
    } catch (e: any) {
      if (e && (e.code === 'SQLITE_CONSTRAINT' || /UNIQUE constraint failed: apps\.slug/i.test(e.message))) {
        res.status(409).json({ error: 'Slug already taken' });
        return;
      }
      throw e;
    }

    const appId = result.lastInsertRowid as number;
    const app = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as any;
    if (kind === 'backend') {
      await withAppConfigurationLock(appId, async () => {
        try {
          await writeBackendEnv(app, {});
        } catch (error) {
          db.prepare('DELETE FROM apps WHERE id = ?').run(appId);
          throw error;
        }
      });
    }

    res.status(201).json({ app: serializeApp(app) });
  } catch (error) {
    if (error instanceof BackendError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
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

    const isBackend = app.kind === 'backend';
    if (isBackend && newSlug !== undefined && newSlug !== app.slug) {
      res.status(409).json({
        error: 'Backend app slug cannot be changed; delete the app and create a new one',
      });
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

        if (!isBackend) {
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
router.delete('/:slug', requireAuth, async (req: Request, res: Response) => {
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
      deleteBackendApp(app.id);
      res.status(202).json({ message: 'Deletion scheduled' });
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
    if (error instanceof BackendError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    console.error('Delete app error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export { router as appsRouter };
