import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/index.js';
import { db } from '../src/db.js';

describe('Auth API', () => {
  beforeEach(() => {
    // Clear users table before each test
    db.exec('DELETE FROM users');
  });

  afterEach(() => {
    // Clean up
    db.exec('DELETE FROM users');
  });

  describe('POST /api/auth/register', () => {
    it('should register a new user with valid email and password', async () => {
      const response = await request(app)
        .post('/api/auth/register')
        .send({ email: 'test@example.com', password: 'password123' });

      expect(response.status).toBe(201);
      expect(response.body).toHaveProperty('user');
      expect(response.body.user).toHaveProperty('email', 'test@example.com');
      expect(response.body.user).not.toHaveProperty('password_hash');
      
      // Check that session cookie is set (auto-login)
      const cookies = response.headers['set-cookie'];
      expect(cookies).toBeDefined();
      expect(cookies[0]).toContain('session=');
    });

    it('should reject duplicate email with 409', async () => {
      // Register first user
      await request(app)
        .post('/api/auth/register')
        .send({ email: 'test@example.com', password: 'password123' });

      // Try to register same email
      const response = await request(app)
        .post('/api/auth/register')
        .send({ email: 'test@example.com', password: 'password456' });

      expect(response.status).toBe(409);
      expect(response.body).toHaveProperty('error', 'Email already registered');
    });

    it('should reject invalid email format', async () => {
      const response = await request(app)
        .post('/api/auth/register')
        .send({ email: 'invalid-email', password: 'password123' });

      expect(response.status).toBe(400);
      expect(response.body).toHaveProperty('error');
    });

    it('should reject short password', async () => {
      const response = await request(app)
        .post('/api/auth/register')
        .send({ email: 'test@example.com', password: '123' });

      expect(response.status).toBe(400);
      expect(response.body).toHaveProperty('error');
    });

    it('should reject missing email or password', async () => {
      const response1 = await request(app)
        .post('/api/auth/register')
        .send({ password: 'password123' });

      expect(response1.status).toBe(400);

      const response2 = await request(app)
        .post('/api/auth/register')
        .send({ email: 'test@example.com' });

      expect(response2.status).toBe(400);
    });
  });

  describe('POST /api/auth/login', () => {
    beforeEach(async () => {
      // Create a test user
      await request(app)
        .post('/api/auth/register')
        .send({ email: 'test@example.com', password: 'password123' });
    });

    it('should login with valid credentials', async () => {
      const response = await request(app)
        .post('/api/auth/login')
        .send({ email: 'test@example.com', password: 'password123' });

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('user');
      expect(response.body.user).toHaveProperty('email', 'test@example.com');
      
      // Check that session cookie is set
      const cookies = response.headers['set-cookie'];
      expect(cookies).toBeDefined();
      expect(cookies[0]).toContain('session=');
    });

    it('should reject invalid password with 401', async () => {
      const response = await request(app)
        .post('/api/auth/login')
        .send({ email: 'test@example.com', password: 'wrongpassword' });

      expect(response.status).toBe(401);
      expect(response.body).toHaveProperty('error', 'Invalid credentials');
    });

    it('should reject non-existent email with 401', async () => {
      const response = await request(app)
        .post('/api/auth/login')
        .send({ email: 'nonexistent@example.com', password: 'password123' });

      expect(response.status).toBe(401);
      expect(response.body).toHaveProperty('error', 'Invalid credentials');
    });

    it('should not leak whether email exists', async () => {
      const response1 = await request(app)
        .post('/api/auth/login')
        .send({ email: 'nonexistent@example.com', password: 'password123' });

      const response2 = await request(app)
        .post('/api/auth/login')
        .send({ email: 'test@example.com', password: 'wrongpassword' });

      // Both should return same error message
      expect(response1.body.error).toBe(response2.body.error);
    });
  });

  describe('POST /api/auth/logout', () => {
    beforeEach(async () => {
      // Create a test user
      await request(app)
        .post('/api/auth/register')
        .send({ email: 'test@example.com', password: 'password123' });
    });

    it('should logout and clear session cookie', async () => {
      // Login first
      const loginResponse = await request(app)
        .post('/api/auth/login')
        .send({ email: 'test@example.com', password: 'password123' });

      const sessionCookie = loginResponse.headers['set-cookie'][0];

      // Logout
      const response = await request(app)
        .post('/api/auth/logout')
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(200);
      
      // Check that session cookie is cleared
      const cookies = response.headers['set-cookie'];
      expect(cookies).toBeDefined();
      expect(cookies[0]).toContain('session=');
      // Cookie can be cleared with either Max-Age=0 or Expires in the past
      expect(cookies[0]).toMatch(/(Max-Age=0|Expires=Thu, 01 Jan 1970)/);
    });
  });

  describe('GET /api/auth/me', () => {
    it('should return current user when authenticated', async () => {
      // Register and get session cookie
      const registerResponse = await request(app)
        .post('/api/auth/register')
        .send({ email: 'test@example.com', password: 'password123' });

      const sessionCookie = registerResponse.headers['set-cookie'][0];

      // Get current user
      const response = await request(app)
        .get('/api/auth/me')
        .set('Cookie', sessionCookie);

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty('user');
      expect(response.body.user).toHaveProperty('email', 'test@example.com');
    });

    it('should return 401 when not authenticated', async () => {
      const response = await request(app).get('/api/auth/me');

      expect(response.status).toBe(401);
    });
  });
});
