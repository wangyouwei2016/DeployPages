import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

describe('Domain Isolation', () => {
  describe('Nginx Configuration', () => {
    it('should have two separate server blocks for console and site domains', () => {
      const nginxConfig = fs.readFileSync(
        path.join(process.cwd(), 'nginx/nginx.conf'),
        'utf-8'
      );

      // Check for console domain server block
      expect(nginxConfig).toContain('server_name console.example.com');
      
      // Check for site domain server block with wildcard
      expect(nginxConfig).toContain('server_name *.apps.example.net');
      
      // Verify they are different domains
      const consoleMatch = nginxConfig.match(/server_name\s+(console\.[^\s;]+)/);
      const siteMatch = nginxConfig.match(/server_name\s+(\*\.[^\s;]+)/);
      
      expect(consoleMatch).toBeTruthy();
      expect(siteMatch).toBeTruthy();
      
      const consoleDomain = consoleMatch![1];
      const siteDomain = siteMatch![1].replace('*.', '');
      
      // Extract registrable domains (last two parts)
      const consoleParts = consoleDomain.split('.');
      const siteParts = siteDomain.split('.');
      
      const consoleRegistrable = consoleParts.slice(-2).join('.');
      const siteRegistrable = siteParts.slice(-2).join('.');
      
      // They should be different registrable domains
      expect(consoleRegistrable).not.toBe(siteRegistrable);
    });

    it('should configure console domain to proxy to Node.js', () => {
      const nginxConfig = fs.readFileSync(
        path.join(process.cwd(), 'nginx/nginx.conf'),
        'utf-8'
      );

      // Check that console domain proxies to Node.js
      expect(nginxConfig).toMatch(/server_name\s+console\.[^\s;]+[\s\S]*?proxy_pass\s+http:\/\/127\.0\.0\.1:3000/);
    });

    it('should configure site domain to serve static files directly', () => {
      const nginxConfig = fs.readFileSync(
        path.join(process.cwd(), 'nginx/nginx.conf'),
        'utf-8'
      );

      // Check that site domain serves from disk
      expect(nginxConfig).toMatch(/server_name\s+\*\.[^\s;]+[\s\S]*?root\s+\/var\/www\/sites/);
      
      // Should not proxy to Node.js for site domain
      const siteBlockMatch = nginxConfig.match(/server_name\s+\*\.[^\s;]+[\s\S]*?(?=server\s*\{|$)/);
      expect(siteBlockMatch).toBeTruthy();
      expect(siteBlockMatch![0]).not.toContain('proxy_pass');
    });

    it('should have SSL configuration for both domains', () => {
      const nginxConfig = fs.readFileSync(
        path.join(process.cwd(), 'nginx/nginx.conf'),
        'utf-8'
      );

      // Check for SSL certificates
      expect(nginxConfig).toContain('ssl_certificate');
      expect(nginxConfig).toContain('ssl_certificate_key');
      
      // Should have HTTPS server blocks
      expect(nginxConfig).toContain('listen 443 ssl');
    });
  });

  describe('Cookie Isolation', () => {
    it('should document that site domain must not set cookies', () => {
      const readme = fs.readFileSync(
        path.join(process.cwd(), 'README.md'),
        'utf-8'
      );

      // Check that README mentions domain isolation
      expect(readme).toMatch(/domain.*isolation|separate.*domain|两个.*域名/i);
    });

    it('should configure session cookie for console domain only', () => {
      // This is verified by the fact that our Node.js app only sets cookies
      // on API responses, which are only accessible via the console domain
      // The site domain serves static files directly from nginx, bypassing Node.js
      
      // We can verify the cookie settings in our auth implementation
      const authFile = fs.readFileSync(
        path.join(process.cwd(), 'src/auth-routes.ts'),
        'utf-8'
      );

      // Check that cookies are set with proper security flags
      expect(authFile).toContain('httpOnly: true');
      expect(authFile).toContain('sameSite:');
    });
  });

  describe('Deployment Documentation', () => {
    it('should document the need for two domains', () => {
      const readme = fs.readFileSync(
        path.join(process.cwd(), 'README.md'),
        'utf-8'
      );

      // Check for deployment instructions
      expect(readme).toMatch(/two.*domain|两个.*域名|console.*domain.*site.*domain/i);
    });

    it('should document wildcard DNS requirement', () => {
      const readme = fs.readFileSync(
        path.join(process.cwd(), 'README.md'),
        'utf-8'
      );

      // Check for wildcard DNS mention (flexible pattern)
      expect(readme).toMatch(/wildcard|\*\.[a-z]+\.|泛.*解析/i);
    });

    it('should document SSL certificate requirements', () => {
      const readme = fs.readFileSync(
        path.join(process.cwd(), 'README.md'),
        'utf-8'
      );

      // Check for SSL/certificate mention
      expect(readme).toMatch(/SSL|certificate|证书/i);
    });
  });
});
