import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { db } from './db.js';
import { config } from './config.js';
import { createSession, hashPassword } from './auth.js';

const STATE_COOKIE = 'sso_state';
const STATE_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes

interface OidcTokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
}

interface OidcUserinfoResponse {
  sub: string;
  [key: string]: unknown;
}

export interface SsoUserProfile {
  userId: string;
  email?: string;
  name?: string;
}

/**
 * OIDC authorization code flow: code → access_token → userinfo.
 */
export async function exchangeCode(code: string, fetchImpl: typeof fetch = fetch): Promise<SsoUserProfile> {
  const { clientId, clientSecret, tokenUrl, userinfoUrl, redirectUri, userIdField } = config.sso;

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const tokenResponse = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${basicAuth}`,
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    }),
  });

  if (!tokenResponse.ok) {
    const errorBody = await tokenResponse.text();
    throw new Error(`Token exchange failed: ${tokenResponse.status} ${errorBody}`);
  }

  const tokens = (await tokenResponse.json()) as OidcTokenResponse;

  // Validate the IdP actually returned an access token before using it; some
  // providers return 200 with an error body instead of a non-2xx status.
  if (!tokens?.access_token || typeof tokens.access_token !== 'string') {
    throw new Error('Token exchange succeeded but no access_token was returned');
  }

  const userinfoResponse = await fetchImpl(userinfoUrl, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });

  if (!userinfoResponse.ok) {
    throw new Error(`Userinfo fetch failed: ${userinfoResponse.status}`);
  }

  const userinfo = (await userinfoResponse.json()) as OidcUserinfoResponse;

  return {
    userId: String(userinfo[userIdField] ?? userinfo.sub),
    email: userinfo.email as string | undefined,
    name: (userinfo.name as string | undefined) || (userinfo.nickname as string | undefined),
  };
}

/**
 * Map an SSO user to a local account. Creates the user on first login with an
 * unusable password so the account can only sign in via SSO.
 */
export async function findOrCreateSsoUserAsync(profile: SsoUserProfile): Promise<{ id: number; email: string }> {
  const email = profile.email || `${profile.userId}@sso.invalid`;

  const existing = db.prepare('SELECT id, email FROM users WHERE email = ?').get(email) as
    | { id: number; email: string }
    | undefined;

  if (existing) {
    return existing;
  }

  const unusableHash = await hashPassword(crypto.randomBytes(32).toString('hex'));
  const result = db
    .prepare('INSERT INTO users (email, password_hash) VALUES (?, ?)')
    .run(email, unusableHash);
  return { id: result.lastInsertRowid as number, email };
}

export const ssoRouter = Router();

// GET /api/auth/sso/config — login page uses this to decide whether to show the SSO button
ssoRouter.get('/api/auth/sso/config', (_req: Request, res: Response) => {
  res.json({
    enabled: config.sso.enabled,
    providerLabel: config.sso.providerLabel,
  });
});

// GET /api/auth/sso/login — redirect to the IdP authorize endpoint
ssoRouter.get('/api/auth/sso/login', (req: Request, res: Response) => {
  if (!config.sso.enabled) {
    res.status(404).json({ error: 'SSO is not enabled' });
    return;
  }

  const state = crypto.randomBytes(16).toString('hex');

  res.cookie(STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.env === 'production',
    maxAge: STATE_MAX_AGE_MS,
  });

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.sso.clientId,
    redirect_uri: config.sso.redirectUri,
    scope: config.sso.scope,
    state,
  });

  res.redirect(`${config.sso.authorizeUrl}?${params.toString()}`);
});

// GET /auth/callback — IdP redirects here with code + state
// Path must match the redirect_uri registered with the IdP exactly.
ssoRouter.get('/auth/callback', async (req: Request, res: Response) => {
  if (!config.sso.enabled) {
    res.status(404).send('SSO is not enabled');
    return;
  }

  const { code, state, error } = req.query;

  if (error) {
    res.redirect(`/login.html?sso_error=${encodeURIComponent(String(error))}`);
    return;
  }

  const storedState = req.cookies?.[STATE_COOKIE];
  if (!state || typeof state !== 'string' || !storedState || state !== storedState) {
    res.status(400).send('Invalid state parameter');
    return;
  }

  if (!code || typeof code !== 'string') {
    res.status(400).send('Missing authorization code');
    return;
  }

  // The state cookie has been consumed: clear it unconditionally so a stolen
  // state value cannot be replayed within its lifetime, even if the token
  // exchange below fails.
  res.clearCookie(STATE_COOKIE);

  try {
    const profile = await exchangeCode(code);
    const user = await findOrCreateSsoUserAsync(profile);
    const token = createSession(user.id, user.email);

    res.cookie('session', token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.env === 'production',
      maxAge: config.session.maxAge,
    });

    res.redirect('/console');
  } catch (err) {
    console.error('[sso] callback error', err);
    res.redirect('/login.html?sso_error=callback_failed');
  }
});
