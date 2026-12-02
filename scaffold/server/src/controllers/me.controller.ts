import type { Request, Response } from 'express';
import type { Session } from '../services/auth.service.js';

export function getMe(_req: Request, res: Response): void {
  const session = res.locals.session as Session;
  res.json({
    sub: session.sub,
    name: session.name,
    email: session.email,
    workspaces: session.workspaces,
  });
}
