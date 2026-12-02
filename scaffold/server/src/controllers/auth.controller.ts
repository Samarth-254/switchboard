import type { Request, Response } from 'express';
import { config } from '../config.js';
import { buildClearSessionCookie, buildSessionCookie } from '../lib/cookies.js';
import {
  completeLoginCallback,
  createLoginRedirectUrl,
  deleteSession,
} from '../services/auth.service.js';

export async function login(_req: Request, res: Response): Promise<void> {
  try {
    const url = await createLoginRedirectUrl();
    res.redirect(302, url);
  } catch (err) {
    console.error('auth login error:', err);
    res.status(502).json({ error: 'oidc_error' });
  }
}

export async function callback(req: Request, res: Response): Promise<void> {
  const code = req.query.code;
  const state = req.query.state;
  if (typeof code !== 'string' || !code || typeof state !== 'string' || !state) {
    res.status(400).json({ error: 'invalid_callback_params' });
    return;
  }

  const result = await completeLoginCallback(code, state);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  res.setHeader('Set-Cookie', buildSessionCookie(result.sessionId));
  res.redirect(302, config.webOrigin);
}

export async function logout(req: Request, res: Response): Promise<void> {
  await deleteSession(req);
  res.setHeader('Set-Cookie', buildClearSessionCookie());
  res.json({ ok: true });
}
