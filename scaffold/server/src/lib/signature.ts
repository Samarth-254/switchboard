import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_SKEW_SECONDS = 300;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const DIGITS_RE = /^\d+$/;

export function verifySignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  nowMs = Date.now(),
): boolean {
  if (!header) {
    return false;
  }

  let tStr: string | undefined;
  let v1Str: string | undefined;

  for (const part of header.split(',')) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx);
    const val = trimmed.slice(eqIdx + 1);
    if (key === 't' && tStr === undefined) {
      tStr = val;
    } else if (key === 'v1' && v1Str === undefined) {
      v1Str = val;
    }
  }

  if (!tStr || !v1Str || !DIGITS_RE.test(tStr) || !SHA256_HEX_RE.test(v1Str)) {
    return false;
  }

  const t = Number(tStr);
  if (!Number.isSafeInteger(t)) {
    return false;
  }

  const nowSeconds = nowMs / 1000;
  if (Math.abs(nowSeconds - t) > MAX_SKEW_SECONDS) {
    return false;
  }

  const expected = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${tStr}.`, 'utf8'), rawBody]))
    .digest();
  const actual = Buffer.from(v1Str, 'hex');

  if (actual.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(actual, expected);
}
