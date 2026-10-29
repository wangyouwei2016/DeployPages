import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/index.js';
import { db } from '../src/db.js';

describe('Apps API', () => {
  let sessionCookie: string;
  let userId: number;

  beforeEach(async () => {
    // Clear all tables
    db.exec('DELETE FROM apps');
    db.exec('DELETE FROM reserved_slugs');
    db.exec('DELETE FROM users');

    // Create a test user and get session cookie
    const registerResponse = await request(app)
      .post('/api/auth/register')
      .send({ email: 'apps-test@example.com', password: 'password123' });

    sessionCookie = registerResponse.headers['set-cookie'][0];
    userId = registerResponse.body.user.id;
  });

  afterEach(() => {
    // Clean up
    db.exec('DELETE FROM apps');
    db.exec('DELETE FROM reserved_slugs');
    db.exec('DELETE FROM users');
  });

  describe('POST /api/apps', () => {
    it('should create a new app with valid slug and title', async () => {
      const response = await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'my-demo', title: 'My Demo App' });

      expect(response.status).toBe(201);
      expect(response.body).toHaveProperty('app');
      expect(response.body.app).toHaveProperty('slug', 'my-demo');
      expect(response.body.app).toHaveProperty('title', 'My Demo App');
      expect(response.body.app).toHaveProperty('userId', userId);
    });

    it('should reject invalid slug format', async () => {
      const response = await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'Invalid-Slug', title: 'Test' });

      expect(response.status).toBe(400);
      expect(response.body).toHaveProperty('error');
    });

    it('should reject slug starting with number', async () => {
      const response = await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: '123-demo', title: 'Test' });

      expect(response.status).toBe(400);
    });

    it('should reject slug with uppercase letters', async () => {
      const response = await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'MyDemo', title: 'Test' });

      expect(response.status).toBe(400);
    });

    it('should reject duplicate slug with 409', async () => {
      // Create first app
      await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'my-demo', title: 'First App' });

      // Try to create app with same slug
      const response = await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'my-demo', title: 'Second App' });

      expect(response.status).toBe(409);
      expect(response.body).toHaveProperty('error', 'Slug already taken');
    });

    it('should reject slug that is in reserved_slugs', async () => {
      // Create and delete an app to reserve the slug
      await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'reserved-demo', title: 'Test' });

      const deleteResponse = await request(app)
        .delete('/api/apps/reserved-demo')
        .set('Cookie', sessionCookie);

      expect(deleteResponse.status).toBe(200);

      // Try to create app with reserved slug
      const response = await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'reserved-demo', title: 'New App' });

      expect(response.status).toBe(409);
      expect(response.body).toHaveProperty('error', 'Slug already taken');
    });

    it('should reject missing slug or title', async () => {
      const response1 = await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ title: 'Test' });

      expect(response1.status).toBe(400);

      const response2 = await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'test' });

      expect(response2.status).toBe(400);
    });

    it('should require authentication', async () => {
      const response = await request(app)
        .post('/api/apps')
        .send({ slug: 'test', title: 'Test' });

      expect(response.status).toBe(401);
    });
  });

  describe('GET /api/apps', () => {
    it('should return list of user apps', async () => {
      // Create multiple apps
      await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'app-one', title: 'App One' });

      await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'app-two', title: 'App Two' });

      const response = await request(app)
        .get('/api/apps')
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('apps');
      expect(response.body.apps).toHaveLength(2);
      expect(response.body.apps[0]).toHaveProperty('slug');
      expect(response.body.apps[0]).toHaveProperty('title');
      expect(response.body.apps[0]).toHaveProperty('createdAt');
    });

    it('should return empty array when user has no apps', async () => {
      const response = await request(app)
        .get('/api/apps')
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('apps');
      expect(response.body.apps).toHaveLength(0);
    });

    it('should require authentication', async () => {
      const response = await request(app).get('/api/apps');

      expect(response.status).toBe(401);
    });
  });

  describe('DELETE /api/apps/:slug', () => {
    it('should delete user app and reserve slug', async () => {
      // Create app
      await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'to-delete', title: 'Test' });

      // Delete app
      const response = await request(app)
        .delete('/api/apps/to-delete')
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('message', 'App deleted successfully');

      // Verify app is gone
      const listResponse = await request(app)
        .get('/api/apps')
        .set('Cookie', sessionCookie);

      expect(listResponse.body.apps).toHaveLength(0);

      // Verify slug is reserved
      const reserved = db.prepare('SELECT slug FROM reserved_slugs WHERE slug = ?').get('to-delete');
      expect(reserved).toBeDefined();
    });

    it('should return 404 for non-existent app', async () => {
      const response = await request(app)
        .delete('/api/apps/nonexistent')
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(404);
    });

    it('should return 403 when trying to delete another user app', async () => {
      // Create another user
      const otherUserResponse = await request(app)
        .post('/api/auth/register')
        .send({ email: 'other@example.com', password: 'password123' });

      const otherSessionCookie = otherUserResponse.headers['set-cookie'][0];

      // Create app as other user
      await request(app)
        .post('/api/apps')
        .set('Cookie', otherSessionCookie)
        .send({ slug: 'other-app', title: 'Other App' });

      // Try to delete as first user
      const response = await request(app)
        .delete('/api/apps/other-app')
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(403);
    });

    it('should require authentication', async () => {
      const response = await request(app).delete('/api/apps/test');

      expect(response.status).toBe(401);
    });
  });

  describe('Quota enforcement', () => {
    it('should reject creating app when quota reached', async () => {
      // Create 10 apps (max quota)
      for (let i = 0; i < 10; i++) {
        await request(app)
          .post('/api/apps')
          .set('Cookie', sessionCookie)
          .send({ slug: `app-${i}`, title: `App ${i}` });
      }

      // Try to create 11th app
      const response = await request(app)
        .post('/api/apps')
        .set('Cookie', sessionCookie)
        .send({ slug: 'app-10', title: 'App 10' });

      expect(response.status).toBe(403);
      expect(response.body).toHaveProperty('error', 'App quota exceeded');
    });
  });
});
