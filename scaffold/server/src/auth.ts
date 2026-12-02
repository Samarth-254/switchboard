import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { config } from './config.js';
import { getRedis } from './redis.js';

export interface WorkspaceMembership {
  id: string;
  role: 'admin' | 'agent';
}

export interface Session {
  sub: string;
  name: string;
  email: string;
  workspaces: WorkspaceMembership[];
}

interface OidcDiscovery {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

const SESSION_COOKIE = 'sb_session';
const SESSION_TTL_SECONDS = 8 * 60 * 60;
const LOGIN_TTL_SECONDS = 600;

let discoveryCache: OidcDiscovery | null = null;
let jwksCache: ReturnType<typeof createRemoteJWKSet> | null = null;

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;

  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

async function getDiscovery(): Promise<OidcDiscovery> {
  if (discoveryCache) return discoveryCache;
  const res = await fetch(`${config.oidc.issuer}/.well-known/openid-configuration`);
  if (!res.ok) {
    throw new Error(`OIDC discovery failed: ${res.status}`);
  }
  const doc = (await res.json()) as OidcDiscovery;
  discoveryCache = doc;
  return doc;
}

function getJwks(jwksUri: string) {
  if (!jwksCache) {
    jwksCache = createRemoteJWKSet(new URL(jwksUri));
  }
  return jwksCache;
}

export async function loadSession(req: IncomingMessage): Promise<Session | null> {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (!sid) return null;
    const raw = await getRedis().get(`sess:${sid}`);
    if (!raw) return null;
    return JSON.parse(raw) as Session;
  } catch {
    return null;
  }
}

export async function requireSession(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const session = await loadSession(req);
  if (!session) {
    res.status(401).json({ error: 'unauthenticated' });
    return;
  }
  res.locals.session = session;
  next();
}

export function requireMember(_workspaceFrom: 'query' = 'query') {
  return (req: Request, res: Response, next: NextFunction): void => {
    const workspace = req.query.workspace;
    if (typeof workspace !== 'string' || workspace.length === 0) {
      res.status(400).json({ error: 'missing_workspace' });
      return;
    }
    const session = res.locals.session as Session | undefined;
    if (!session || !session.workspaces.some((w) => w.id === workspace)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    res.locals.workspace = workspace;
    next();
  };
}

export const authRouter = Router();

authRouter.get('/login', async (_req, res) => {
  try {
    const discovery = await getDiscovery();
    const state = randomBytes(16).toString('base64url');
    const nonce = randomBytes(16).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');

    await getRedis().set(
      `login:${state}`,
      JSON.stringify({ verifier, nonce }),
      'EX',
      LOGIN_TTL_SECONDS,
    );

    const url = new URL(discovery.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', config.oidc.clientId);
    url.searchParams.set('redirect_uri', config.oidc.redirectUri);
    url.searchParams.set('scope', 'openid profile email');
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', pkceChallenge(verifier));
    url.searchParams.set('code_challenge_method', 'S256');

    res.redirect(302, url.toString());
  } catch (err) {
    console.error('auth login error:', err);
    res.status(502).json({ error: 'oidc_error' });
  }
});

authRouter.get('/callback', async (req, res) => {
  const code = req.query.code;
  const state = req.query.state;
  if (typeof code !== 'string' || !code || typeof state !== 'string' || !state) {
    res.status(400).json({ error: 'invalid_callback_params' });
    return;
  }

  let stored: { verifier: string; nonce: string };
  try {
    const raw = await getRedis().getdel(`login:${state}`);
    if (!raw) {
      res.status(400).json({ error: 'invalid_state' });
      return;
    }
    stored = JSON.parse(raw) as { verifier: string; nonce: string };
  } catch (err) {
    console.error('auth callback state error:', err);
    res.status(400).json({ error: 'invalid_state' });
    return;
  }

  let discovery: OidcDiscovery;
  let idToken: string;
  try {
    discovery = await getDiscovery();
    const tokenRes = await fetch(discovery.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: config.oidc.redirectUri,
        client_id: config.oidc.clientId,
        client_secret: config.oidc.clientSecret,
        code_verifier: stored.verifier,
      }),
    });
    if (!tokenRes.ok) {
      res.status(502).json({ error: 'token_exchange_failed' });
      return;
    }
    const tokenJson = (await tokenRes.json()) as { id_token?: unknown };
    if (typeof tokenJson.id_token !== 'string') {
      res.status(502).json({ error: 'missing_id_token' });
      return;
    }
    idToken = tokenJson.id_token;
  } catch (err) {
    console.error('auth token exchange error:', err);
    res.status(502).json({ error: 'token_exchange_failed' });
    return;
  }

  let payload: Record<string, unknown>;
  try {
    const verified = await jwtVerify(idToken, getJwks(discovery.jwks_uri), {
      issuer: config.oidc.issuer,
      audience: config.oidc.clientId,
    });
    payload = verified.payload as Record<string, unknown>;
  } catch (err) {
    console.error('auth jwt verify error:', err);
    res.status(401).json({ error: 'invalid_id_token' });
    return;
  }

  if (payload.nonce !== stored.nonce) {
    res.status(400).json({ error: 'invalid_nonce' });
    return;
  }

  const rawWorkspaces = Array.isArray(payload.workspaces) ? payload.workspaces : [];
  const workspaces: WorkspaceMembership[] = [];
  for (const entry of rawWorkspaces) {
    if (
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as { id?: unknown }).id === 'string' &&
      ((entry as { role?: unknown }).role === 'admin' ||
        (entry as { role?: unknown }).role === 'agent')
    ) {
      workspaces.push({
        id: (entry as { id: string }).id,
        role: (entry as { role: 'admin' | 'agent' }).role,
      });
    }
  }

  const session: Session = {
    sub: typeof payload.sub === 'string' ? payload.sub : '',
    name: typeof payload.name === 'string' ? payload.name : '',
    email: typeof payload.email === 'string' ? payload.email : '',
    workspaces,
  };

  const sessionId = randomBytes(32).toString('base64url');
  await getRedis().set(
    `sess:${sessionId}`,
    JSON.stringify(session),
    'EX',
    SESSION_TTL_SECONDS,
  );

  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${sessionId}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}`,
  );
  res.redirect(302, config.webOrigin);
});

authRouter.post('/logout', async (req, res) => {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (sid) {
      await getRedis().del(`sess:${sid}`);
    }
  } catch {
    // ignore Redis error on logout
  }
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
  );
  res.json({ ok: true });
});
