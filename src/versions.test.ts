import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import AdmZip from 'adm-zip';
import { app } from '../src/index.js';
import { db } from '../src/db.js';
import fs from 'fs';
import path from 'path';
import { config } from '../src/config.js';

describe('Versions API', () => {
  let sessionCookie: string;
  let userId: number;
  const testSlug = 'test-app';

  beforeEach(async () => {
    // Clear all tables
    db.exec('DELETE FROM versions');
    db.exec('DELETE FROM apps');
    db.exec('DELETE FROM reserved_slugs');
    db.exec('DELETE FROM users');

    // Create test sites directory
    const sitesDir = path.join(config.sites.root, testSlug);
    fs.mkdirSync(sitesDir, { recursive: true });

    // Create a test user and get session cookie
    const registerResponse = await request(app)
      .post('/api/auth/register')
      .send({ email: 'versions-test@example.com', password: 'password123' });

    sessionCookie = registerResponse.headers['set-cookie'][0];
    userId = registerResponse.body.user.id;

    // Create a test app
    await request(app)
      .post('/api/apps')
      .set('Cookie', sessionCookie)
      .send({ slug: testSlug, title: 'Test App' });
  });

  afterEach(() => {
    // Clean up
    db.exec('DELETE FROM versions');
    db.exec('DELETE FROM apps');
    db.exec('DELETE FROM reserved_slugs');
    db.exec('DELETE FROM users');

    // Clean up test sites directory
    const sitesDir = path.join(config.sites.root, testSlug);
    if (fs.existsSync(sitesDir)) {
      fs.rmSync(sitesDir, { recursive: true, force: true });
    }
  });

  function createTestZip(files: { name: string; content: string }[]): Buffer {
    const zip = new AdmZip();
    for (const file of files) {
      zip.addFile(file.name, Buffer.from(file.content));
    }
    return zip.toBuffer();
  }

  describe('POST /api/apps/:slug/versions', () => {
    it('should upload and publish a valid zip', async () => {
      const zipBuffer = createTestZip([
        { name: 'index.html', content: '<html><body>Test</body></html>' },
        { name: 'style.css', content: 'body { color: red; }' },
      ]);

      const response = await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie)
        .attach('bundle', zipBuffer, 'bundle.zip');

      expect(response.status).toBe(201);
      expect(response.body).toHaveProperty('version');
      expect(response.body.version).toHaveProperty('versionNumber', 1);
      expect(response.body.version).toHaveProperty('bundleSize');

      // Verify version directory was created
      const versionDir = path.resolve(config.sites.root, testSlug, 'versions', '1');
      expect(fs.existsSync(versionDir)).toBe(true);

      // Verify current symlink
      const currentLink = path.resolve(config.sites.root, testSlug, 'current');
      if (!fs.existsSync(currentLink)) {
        console.log('Current link does not exist:', currentLink);
        console.log('Sites root:', config.sites.root);
        console.log('Test slug:', testSlug);
        console.log('Version dir:', versionDir);
        console.log('Version dir exists:', fs.existsSync(versionDir));
        const slugDir = path.resolve(config.sites.root, testSlug);
        console.log('Slug dir contents:', fs.readdirSync(slugDir));
        console.log('Symlink target:', fs.readlinkSync(currentLink));
      }
      expect(fs.existsSync(currentLink)).toBe(true);
      expect(fs.readlinkSync(currentLink)).toBe(versionDir);
    });

    it('should reject upload without file', async () => {
      const response = await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(400);
      expect(response.body).toHaveProperty('error', 'No file uploaded');
    });

    it('should reject upload with invalid file type', async () => {
      const response = await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie)
        .attach('bundle', Buffer.from('not a zip'), 'bundle.txt');

      expect(response.status).toBe(400);
    });

    it('should reject upload with disallowed file extension', async () => {
      const zipBuffer = createTestZip([
        { name: 'script.php', content: '<?php echo "test"; ?>' },
      ]);

      const response = await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie)
        .attach('bundle', zipBuffer, 'bundle.zip');

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('File type not allowed');
    });

    it('should create version 2 on second upload', async () => {
      const zipBuffer1 = createTestZip([
        { name: 'index.html', content: '<html>Version 1</html>' },
      ]);

      await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie)
        .attach('bundle', zipBuffer1, 'bundle.zip');

      const zipBuffer2 = createTestZip([
        { name: 'index.html', content: '<html>Version 2</html>' },
      ]);

      const response = await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie)
        .attach('bundle', zipBuffer2, 'bundle.zip');

      expect(response.status).toBe(201);
      expect(response.body.version.versionNumber).toBe(2);
    });

    it('should return 404 for non-existent app', async () => {
      const zipBuffer = createTestZip([
        { name: 'index.html', content: '<html>Test</html>' },
      ]);

      const response = await request(app)
        .post('/api/apps/nonexistent/versions')
        .set('Cookie', sessionCookie)
        .attach('bundle', zipBuffer, 'bundle.zip');

      expect(response.status).toBe(404);
    });

    it('should return 403 when uploading to another user app', async () => {
      // Create another user
      const otherUserResponse = await request(app)
        .post('/api/auth/register')
        .send({ email: 'other@example.com', password: 'password123' });

      const otherSessionCookie = otherUserResponse.headers['set-cookie'][0];

      const zipBuffer = createTestZip([
        { name: 'index.html', content: '<html>Test</html>' },
      ]);

      const response = await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', otherSessionCookie)
        .attach('bundle', zipBuffer, 'bundle.zip');

      expect(response.status).toBe(403);
    });

    it('should require authentication', async () => {
      const zipBuffer = createTestZip([
        { name: 'index.html', content: '<html>Test</html>' },
      ]);

      const response = await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .attach('bundle', zipBuffer, 'bundle.zip');

      expect(response.status).toBe(401);
    });
  });

  describe('GET /api/apps/:slug/versions', () => {
    it('should list versions for an app', async () => {
      // Upload two versions
      const zipBuffer1 = createTestZip([
        { name: 'index.html', content: '<html>Version 1</html>' },
      ]);

      await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie)
        .attach('bundle', zipBuffer1, 'bundle.zip');

      const zipBuffer2 = createTestZip([
        { name: 'index.html', content: '<html>Version 2</html>' },
      ]);

      await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie)
        .attach('bundle', zipBuffer2, 'bundle.zip');

      const response = await request(app)
        .get(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('versions');
      expect(response.body.versions).toHaveLength(2);
      expect(response.body.versions[0].versionNumber).toBe(2); // Most recent first
      expect(response.body.versions[1].versionNumber).toBe(1);
    });

    it('should return empty array for app with no versions', async () => {
      const response = await request(app)
        .get(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(200);
      expect(response.body.versions).toHaveLength(0);
    });

    it('should return 404 for non-existent app', async () => {
      const response = await request(app)
        .get('/api/apps/nonexistent/versions')
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(404);
    });

    it('should require authentication', async () => {
      const response = await request(app)
        .get(`/api/apps/${testSlug}/versions`);

      expect(response.status).toBe(401);
    });
  });

  describe('POST /api/apps/:slug/rollback', () => {
    it('should rollback to a previous version', async () => {
      // Upload version 1
      const zipBuffer1 = createTestZip([
        { name: 'index.html', content: '<html>Version 1</html>' },
      ]);

      await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie)
        .attach('bundle', zipBuffer1, 'bundle.zip');

      // Upload version 2
      const zipBuffer2 = createTestZip([
        { name: 'index.html', content: '<html>Version 2</html>' },
      ]);

      await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie)
        .attach('bundle', zipBuffer2, 'bundle.zip');

      // Verify current points to version 2
      const currentLink = path.resolve(config.sites.root, testSlug, 'current');
      expect(fs.readlinkSync(currentLink)).toContain('versions/2');

      // Rollback to version 1
      const response = await request(app)
        .post(`/api/apps/${testSlug}/rollback`)
        .set('Cookie', sessionCookie)
        .send({ versionNumber: 1 });

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('message', 'Rolled back successfully');
      expect(response.body.version.versionNumber).toBe(1);

      // Verify current now points to version 1
      expect(fs.readlinkSync(currentLink)).toContain('versions/1');

      // Verify content is version 1
      const indexContent = fs.readFileSync(path.resolve(currentLink, 'index.html'), 'utf-8');
      expect(indexContent).toContain('Version 1');
    });

    it('should return 200 when rolling back to already active version', async () => {
      // Upload version 1
      const zipBuffer1 = createTestZip([
        { name: 'index.html', content: '<html>Version 1</html>' },
      ]);

      await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie)
        .attach('bundle', zipBuffer1, 'bundle.zip');

      // Rollback to version 1 (already active)
      const response = await request(app)
        .post(`/api/apps/${testSlug}/rollback`)
        .set('Cookie', sessionCookie)
        .send({ versionNumber: 1 });

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('message', 'Version is already active');
    });

    it('should return 404 for non-existent version', async () => {
      const response = await request(app)
        .post(`/api/apps/${testSlug}/rollback`)
        .set('Cookie', sessionCookie)
        .send({ versionNumber: 999 });

      expect(response.status).toBe(404);
      expect(response.body).toHaveProperty('error', 'Version not found');
    });

    it('should return 404 for non-existent app', async () => {
      const response = await request(app)
        .post('/api/apps/nonexistent/rollback')
        .set('Cookie', sessionCookie)
        .send({ versionNumber: 1 });

      expect(response.status).toBe(404);
    });

    it('should return 400 when version number is missing', async () => {
      const response = await request(app)
        .post(`/api/apps/${testSlug}/rollback`)
        .set('Cookie', sessionCookie)
        .send({});

      expect(response.status).toBe(400);
      expect(response.body).toHaveProperty('error', 'Version number is required');
    });

    it('should return 403 when rolling back another user app', async () => {
      // Create another user
      const otherUserResponse = await request(app)
        .post('/api/auth/register')
        .send({ email: 'other@example.com', password: 'password123' });

      const otherSessionCookie = otherUserResponse.headers['set-cookie'][0];

      // Upload version as first user
      const zipBuffer = createTestZip([
        { name: 'index.html', content: '<html>Test</html>' },
      ]);

      await request(app)
        .post(`/api/apps/${testSlug}/versions`)
        .set('Cookie', sessionCookie)
        .attach('bundle', zipBuffer, 'bundle.zip');

      // Try to rollback as other user
      const response = await request(app)
        .post(`/api/apps/${testSlug}/rollback`)
        .set('Cookie', otherSessionCookie)
        .send({ versionNumber: 1 });

      expect(response.status).toBe(403);
    });

    it('should require authentication', async () => {
      const response = await request(app)
        .post(`/api/apps/${testSlug}/rollback`)
        .send({ versionNumber: 1 });

      expect(response.status).toBe(401);
    });
  });
});
