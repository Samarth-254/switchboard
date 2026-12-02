import type { NextFunction, Request, Response } from 'express';

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  console.error('request error:', err);
  const status =
    typeof err === 'object' && err !== null && 'status' in err
      ? (err as { status?: unknown }).status
      : undefined;
  const type =
    typeof err === 'object' && err !== null && 'type' in err
      ? (err as { type?: unknown }).type
      : undefined;

  if (
    status === 400 ||
    status === 413 ||
    type === 'entity.too.large' ||
    type === 'entity.parse.failed'
  ) {
    res.status(400).json({ error: 'bad_request' });
    return;
  }

  res.status(500).json({ error: 'internal' });
}
