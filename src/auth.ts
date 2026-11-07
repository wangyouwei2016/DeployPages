import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { db } from './db.js';
import { config } from './config.js';

// Extend Express Request type to include user
declare global {
  namespace Express {
    interface Request {
      user?: {
        userId: number;
        email: string;
        isAdmin?: boolean;
      };
    }
  }
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function createSession(userId: number, email: string): string {
  const token = generateSessionToken();
  const expiresAt = Date.now() + config.session.maxAge;
  db.prepare('INSERT INTO sessions (token, user_id, email, expires_at) VALUES (?, ?, ?, ?)')
    .run(token, userId, email, expiresAt);
  return token;
}

export function getSession(token: string): { userId: number; email: string; isAdmin: boolean } | null {
  const session = db.prepare(`
    SELECT s.user_id, s.email, u.is_admin 
    FROM sessions s 
    JOIN users u ON u.id = s.user_id 
    WHERE s.token = ?
  `).get(token) as any;
  if (!session) return null;
  if (Date.now() > session.expires_at) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return { userId: session.user_id, email: session.email, isAdmin: session.is_admin === 1 };
}

export function deleteSession(token: string): void {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

export function generateApiKey(): { rawKey: string; keyHash: string; keyPrefix: string } {
  const rawKey = 'spk_' + crypto.randomBytes(32).toString('hex');
  const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
  return { rawKey, keyHash, keyPrefix: rawKey.slice(0, 12) + '...' };
}

export function sessionMiddleware(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    const keyHash = crypto.createHash('sha256').update(token).digest('hex');
    const keyRow = db.prepare(
      'SELECT ak.user_id, u.email, u.is_admin FROM api_keys ak JOIN users u ON u.id = ak.user_id WHERE ak.key_hash = ?'
    ).get(keyHash) as { user_id: number; email: string; is_admin: number } | undefined;

    if (keyRow) {
      db.prepare("UPDATE api_keys SET last_used_at = datetime('now') WHERE key_hash = ?").run(keyHash);
      req.user = { userId: keyRow.user_id, email: keyRow.email, isAdmin: keyRow.is_admin === 1 };
    }
    next();
    return;
  }

  const token = req.cookies.session;
  if (!token) {
    next();
    return;
  }

  const session = getSession(token);
  if (!session) {
    next();
    return;
  }

  req.user = session;
  next();
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.user || !req.user.isAdmin) {
    res.status(403).json({ error: 'Admin access required' });
    return;
  }
  next();
}

export function canDeployBackend(userId: number, isAdmin: boolean): boolean {
  if (isAdmin) return true;
  const row = db.prepare('SELECT can_deploy_backend FROM users WHERE id = ?').get(userId) as
    | { can_deploy_backend: number }
    | undefined;
  return row?.can_deploy_backend === 1;
}

export function requireBackendPilot(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  if (!canDeployBackend(req.user.userId, Boolean(req.user.isAdmin))) {
    res.status(403).json({ error: 'Backend app deployment is not enabled for this user' });
    return;
  }
  next();
}

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function isValidEmail(email: string): boolean {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
}

export function isValidPassword(password: string): boolean {
  return password.length >= 6;
}
