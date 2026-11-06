import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import { app } from '../src/index.js';
import { db } from '../src/db.js';
import { config } from '../src/config.js';

describe('Admin API', () => {
  let adminCookie: string;
  let userCookie: string;

  const adminSlug = 'admin-del-app';
  const userSlug = 'admin-del-user-app';

  function siteDir(slug: string): string {
    return path.resolve(config.sites.root, slug);
  }

  function createSiteFiles(slug: string): void {
    fs.mkdirSync(path.resolve(config.sites.root, slug, 'versions', '1'), { recursive: true });
    fs.writeFileSync(path.resolve(config.sites.root, slug, 'versions', '1', 'index.html'), '<h1>ok</h1>');
  }

  beforeEach(async () => {
    db.exec('DELETE FROM apps');
    db.exec('DELETE FROM users');

    const adminReg = await request(app)
      .post('/api/auth/register')
      .send({ email: 'admin-test@example.com', password: 'password123' });
    db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(adminReg.body.user.id);
    adminCookie = adminReg.headers['set-cookie'][0];

    const userReg = await request(app)
      .post('/api/auth/register')
      .send({ email: 'user-test@example.com', password: 'password123' });
    userCookie = userReg.headers['set-cookie'][0];
  });

  afterEach(() => {
    for (const slug of [adminSlug, userSlug]) {
      fs.rmSync(siteDir(slug), { recursive: true, force: true });
    }
    db.exec('DELETE FROM apps');
    db.exec('DELETE FROM users');
  });

  describe('DELETE /api/admin/apps/:slug', () => {
    it('rejects non-admin users', async () => {
      await request(app)
        .post('/api/apps')
        .set('Cookie', userCookie)
        .send({ slug: userSlug, title: 'User App' });

      const response = await request(app)
        .delete(`/api/admin/apps/${userSlug}`)
        .set('Cookie', userCookie);

      expect(response.status).toBe(403);
    });

    it('deletes any user app with its site files', async () => {
      await request(app)
        .post('/api/apps')
        .set('Cookie', userCookie)
        .send({ slug: userSlug, title: 'User App' });
      createSiteFiles(userSlug);
      expect(fs.existsSync(siteDir(userSlug))).toBe(true);

      const response = await request(app)
        .delete(`/api/admin/apps/${userSlug}`)
        .set('Cookie', adminCookie);

      expect(response.status).toBe(200);
      expect((db.prepare('SELECT COUNT(*) as count FROM apps WHERE slug = ?').get(userSlug) as any).count).toBe(0);
      expect(fs.existsSync(siteDir(userSlug))).toBe(false);
    });

    it('returns 404 for unknown or invalid slug', async () => {
      const unknown = await request(app)
        .delete('/api/admin/apps/never-existed')
        .set('Cookie', adminCookie);
      expect(unknown.status).toBe(404);

      const invalid = await request(app)
        .delete('/api/admin/apps/%2e%2e%2fetc')
        .set('Cookie', adminCookie);
      expect(invalid.status).toBe(404);
    });
  });

  describe('DELETE /api/admin/users/:id', () => {
    it('rejects non-admin users', async () => {
      const target = (db.prepare("SELECT id FROM users WHERE email = 'admin-test@example.com'").get() as any).id;

      const response = await request(app)
        .delete(`/api/admin/users/${target}`)
        .set('Cookie', userCookie);

      expect(response.status).toBe(403);
    });

    it('prevents deleting own account', async () => {
      const adminId = (db.prepare("SELECT id FROM users WHERE email = 'admin-test@example.com'").get() as any).id;

      const response = await request(app)
        .delete(`/api/admin/users/${adminId}`)
        .set('Cookie', adminCookie);

      expect(response.status).toBe(400);
    });

    it('deletes user, cascades apps, and removes site files', async () => {
      await request(app)
        .post('/api/apps')
        .set('Cookie', userCookie)
        .send({ slug: userSlug, title: 'User App' });
      createSiteFiles(userSlug);

      const targetId = (db.prepare("SELECT id FROM users WHERE email = 'user-test@example.com'").get() as any).id;

      const response = await request(app)
        .delete(`/api/admin/users/${targetId}`)
        .set('Cookie', adminCookie);

      expect(response.status).toBe(200);
      expect((db.prepare('SELECT COUNT(*) as count FROM users WHERE id = ?').get(targetId) as any).count).toBe(0);
      expect((db.prepare('SELECT COUNT(*) as count FROM apps WHERE slug = ?').get(userSlug) as any).count).toBe(0);
      expect(fs.existsSync(siteDir(userSlug))).toBe(false);
    });

    it('returns 404 for unknown user id', async () => {
      const response = await request(app)
        .delete('/api/admin/users/999999')
        .set('Cookie', adminCookie);

      expect(response.status).toBe(404);
    });
  });
});
