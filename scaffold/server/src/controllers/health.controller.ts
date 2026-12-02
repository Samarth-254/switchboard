import type { Request, Response } from 'express';

export function healthz(req: Request, res: Response): void {
  if (!req.app.locals.ready) {
    res.status(503).json({ ok: false });
    return;
  }
  res.json({ ok: true });
}
