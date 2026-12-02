import type { NextFunction, Request, Response } from 'express';
import { loadSession, type Session } from '../services/auth.service.js';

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
