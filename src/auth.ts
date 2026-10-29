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
      };
    }
  }
}

// In-memory session store (for MVP; use Redis in production)
const sessions = new Map<string, { userId: number; email: string; expiresAt: number }>();

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function createSession(userId: number, email: string): string {
  const token = generateSessionToken();
  const expiresAt = Date.now() + config.session.maxAge;
  sessions.set(token, { userId, email, expiresAt });
  return token;
}

export function getSession(token: string): { userId: number; email: string } | null {
  const session = sessions.get(token);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    sessions.delete(token);
    return null;
  }
  return { userId: session.userId, email: session.email };
}

export function deleteSession(token: string): void {
  sessions.delete(token);
}

export function sessionMiddleware(req: Request, res: Response, next: NextFunction): void {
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
