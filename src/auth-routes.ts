import { Router, Request, Response } from 'express';
import { db } from './db.js';
import {
  createSession,
  deleteSession,
  hashPassword,
  verifyPassword,
  isValidEmail,
  isValidPassword,
  requireAuth,
} from './auth.js';
import { config } from './config.js';
import { toIsoUtc } from './time.js';

const router = Router();

// Shared session-cookie options so register/login/logout can't drift apart.
function setSessionCookie(res: Response, token: string): void {
  res.cookie('session', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.env === 'production',
    maxAge: config.session.maxAge,
  });
}

// POST /api/auth/register
router.post('/register', async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body ?? {};

    // Validate input types first so a non-string body can't reach the SQL query.
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
      res.status(400).json({ error: 'Email and password are required' });
      return;
    }

    if (!isValidEmail(email)) {
      res.status(400).json({ error: 'Invalid email format' });
      return;
    }

    if (!isValidPassword(password)) {
      res.status(400).json({ error: 'Password must be at least 8 characters' });
      return;
    }

    // Check if email already exists
    const existingUser = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existingUser) {
      res.status(409).json({ error: 'Email already registered' });
      return;
    }

    // Hash password and create user
    const passwordHash = await hashPassword(password);
    const result = db
      .prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)')
      .run(email, passwordHash);

    const userId = result.lastInsertRowid as number;

    // Create session (auto-login)
    const token = createSession(userId, email);
    setSessionCookie(res, token);

    // Return user info. Read back the DB timestamp so it matches the stored value.
    const row = db.prepare('SELECT created_at FROM users WHERE id = ?').get(userId) as { created_at: string } | undefined;
    const user = { id: userId, email, createdAt: toIsoUtc(row?.created_at) ?? new Date().toISOString() };
    res.status(201).json({ user });
  } catch (error) {
    console.error('Register error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/auth/login
router.post('/login', async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body ?? {};

    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
      res.status(400).json({ error: 'Email and password are required' });
      return;
    }

    // Find user
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email) as any;
    if (!user) {
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }

    // Verify password
    const validPassword = await verifyPassword(password, user.password_hash);
    if (!validPassword) {
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }

    // Create session
    const token = createSession(user.id, user.email);
    setSessionCookie(res, token);

    // Return user info
    const userInfo = { id: user.id, email: user.email, createdAt: toIsoUtc(user.created_at) };
    res.status(200).json({ user: userInfo });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req: Request, res: Response) => {
  const token = req.cookies.session;
  if (token) {
    deleteSession(token);
  }

  // Clear session cookie
  res.clearCookie('session', {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.env === 'production',
  });

  res.status(200).json({ message: 'Logged out successfully' });
});

// GET /api/auth/me
router.get('/me', requireAuth, (req: Request, res: Response) => {
  try {
    const user = db.prepare('SELECT id, email, created_at, is_admin FROM users WHERE id = ?').get(req.user!.userId) as any;

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const userInfo = { id: user.id, email: user.email, createdAt: toIsoUtc(user.created_at), isAdmin: user.is_admin === 1 };
    res.status(200).json({ user: userInfo });
  } catch (error) {
    console.error('Me error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export { router as authRouter };
