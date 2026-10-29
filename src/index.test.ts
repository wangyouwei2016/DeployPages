import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { app } from '../src/index.js';

describe('Project Scaffolding', () => {
  it('should respond to health check', async () => {
    const response = await request(app).get('/health');
    expect(response.status).toBe(200);
    expect(response.body).toHaveProperty('status', 'ok');
    expect(response.body).toHaveProperty('timestamp');
  });

  it('should redirect root route to login or console', async () => {
    const response = await request(app).get('/');
    // Should redirect to login.html or console.html (302)
    expect(response.status).toBe(302);
    expect(response.headers.location).toMatch(/\/(login|console)\.html/);
  });
});
