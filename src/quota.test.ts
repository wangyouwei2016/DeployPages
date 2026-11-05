import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/index.js';
import { db } from '../src/db.js';
import { config } from '../src/config.js';

describe('Quota API', () => {
  let sessionCookie: string;
  let userId: number;

  beforeEach(async () => {
    // Clear all tables
    db.exec('DELETE FROM versions');
    db.exec('DELETE FROM apps');
    db.exec('DELETE FROM reserved_slugs');
    db.exec('DELETE FROM users');

    // Create a test user and get session cookie
    const registerResponse = await request(app)
      .post('/api/auth/register')
      .send({ email: 'quota-test@example.com', password: 'password123' });

    sessionCookie = registerResponse.headers['set-cookie'][0];
    userId = registerResponse.body.user.id;
  });

  afterEach(() => {
    // Clean up
    db.exec('DELETE FROM versions');
    db.exec('DELETE FROM apps');
    db.exec('DELETE FROM reserved_slugs');
    db.exec('DELETE FROM users');
  });

  describe('GET /api/quota', () => {
    it('should return quota usage for authenticated user', async () => {
      const response = await request(app)
        .get('/api/quota')
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('apps');
      expect(response.body).toHaveProperty('disk');
      expect(response.body.apps).toHaveProperty('used', 0);
      expect(response.body.apps).toHaveProperty('limit', 10);
      expect(response.body.disk).toHaveProperty('used', 0);
      expect(response.body.disk).toHaveProperty('limit', 2 * 1024 * 1024 * 1024);
    });

    it('should reflect app count after creating apps', async () => {
      // Create 3 apps
      for (let i = 0; i < 3; i++) {
        await request(app)
          .post('/api/apps')
          .set('Cookie', sessionCookie)
          .send({ slug: `app-${i}`, title: `App ${i}` });
      }

      const response = await request(app)
        .get('/api/quota')
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(200);
      expect(response.body.apps.used).toBe(3);
    });

    it('should reflect disk usage after uploading versions', async () => {
      // Create app
      await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'test-app', title: 'Test App' });

      // Upload a version (mock disk usage)
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      zip.addFile('index.html', Buffer.from('<html>Test</html>'));
      const zipBuffer = zip.toBuffer();

      await request(app)
        .post('/api/apps/test-app/versions')
        .set('Cookie', sessionCookie)
        .attach('bundle', zipBuffer, 'bundle.zip');

      const response = await request(app)
        .get('/api/quota')
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(200);
      expect(response.body.disk.used).toBeGreaterThan(0);
    });

    it('should only count the current user disk usage', async () => {
      const otherRegister = await request(app)
        .post('/api/auth/register')
        .send({ email: 'quota-other@example.com', password: 'password123' });
      const otherCookie = otherRegister.headers['set-cookie'][0];

      await request(app)
        .post('/api/apps')
        .set('Cookie', otherCookie)
        .send({ slug: 'other-app', title: 'Other App' });

      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      zip.addFile('index.html', Buffer.from('<html>Other</html>'));
      await request(app)
        .post('/api/apps/other-app/versions')
        .set('Cookie', otherCookie)
        .attach('bundle', zip.toBuffer(), 'bundle.zip');

      const mine = await request(app).get('/api/quota').set('Cookie', sessionCookie);
      const theirs = await request(app).get('/api/quota').set('Cookie', otherCookie);

      expect(mine.body.disk.used).toBe(0);
      expect(theirs.body.disk.used).toBeGreaterThan(0);
    });

    it('should reject uploads exceeding the per-user disk quota', async () => {
      await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'quota-app', title: 'Quota App' });

      const original = config.quota.maxDiskBytesPerUser;
      config.quota.maxDiskBytesPerUser = 1;
      try {
        const AdmZip = require('adm-zip');
        const zip = new AdmZip();
        zip.addFile('index.html', Buffer.from('<html>Quota</html>'));
        const response = await request(app)
          .post('/api/apps/quota-app/versions')
          .set('Cookie', sessionCookie)
          .attach('bundle', zip.toBuffer(), 'bundle.zip');

        expect(response.status).toBe(403);
        expect(response.body.error).toBe('User disk quota exceeded');
      } finally {
        config.quota.maxDiskBytesPerUser = original;
      }
    });

    it('should require authentication', async () => {
      const response = await request(app).get('/api/quota');

      expect(response.status).toBe(401);
    });
  });
});
