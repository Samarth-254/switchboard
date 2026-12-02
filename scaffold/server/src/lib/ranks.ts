export const RANK = {
  queued: 0,
  sent: 1,
  delivered: 2,
  failed: 2,
} as const;

export function backoffMs(attempts: number): number {
  const base = Math.min(4000, 500 * Math.pow(2, attempts));
  const jitter = Math.floor(Math.random() * 251);
  return base + jitter;
}
