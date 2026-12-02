import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';

export function requireGraderToken(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const token = req.get('x-grader-token');
  if (!token || token !== config.graderToken) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
}
