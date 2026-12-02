import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { config } from '../config.js';
import {
  parseCookies,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
} from '../lib/cookies.js';
import { getRedis } from '../redis.js';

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

const LOGIN_TTL_SECONDS = 600;

let discoveryCache: OidcDiscovery | null = null;
let jwksCache: ReturnType<typeof createRemoteJWKSet> | null = null;

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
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

export async function createLoginRedirectUrl(): Promise<string> {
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

  return url.toString();
}

export type CallbackResult =
  | { ok: true; sessionId: string }
  | { ok: false; status: 400 | 401 | 502; error: string };

export async function completeLoginCallback(
  code: string,
  state: string,
): Promise<CallbackResult> {
  let stored: { verifier: string; nonce: string };
  try {
    const raw = await getRedis().getdel(`login:${state}`);
    if (!raw) {
      return { ok: false, status: 400, error: 'invalid_state' };
    }
    stored = JSON.parse(raw) as { verifier: string; nonce: string };
  } catch (err) {
    console.error('auth callback state error:', err);
    return { ok: false, status: 400, error: 'invalid_state' };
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
      return { ok: false, status: 502, error: 'token_exchange_failed' };
    }
    const tokenJson = (await tokenRes.json()) as { id_token?: unknown };
    if (typeof tokenJson.id_token !== 'string') {
      return { ok: false, status: 502, error: 'missing_id_token' };
    }
    idToken = tokenJson.id_token;
  } catch (err) {
    console.error('auth token exchange error:', err);
    return { ok: false, status: 502, error: 'token_exchange_failed' };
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
    return { ok: false, status: 401, error: 'invalid_id_token' };
  }

  if (payload.nonce !== stored.nonce) {
    return { ok: false, status: 400, error: 'invalid_nonce' };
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

  return { ok: true, sessionId };
}

export async function deleteSession(req: IncomingMessage): Promise<void> {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (sid) {
      await getRedis().del(`sess:${sid}`);
    }
  } catch {
    // ignore Redis error on logout
  }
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
