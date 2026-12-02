import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { config } from './config.js';
import { getDb } from './db.js';
import { appendEvent, isDuplicateKeyError } from './events.js';
import { applyStatus } from './outbox.js';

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function webhookHandler(req: Request, res: Response): Promise<void> {
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const sigHeader = req.get('x-pigeon-signature');

  if (!verifySignature(rawBody, sigHeader, config.pigeon.webhookSecret)) {
    res.status(401).json({ error: 'invalid_signature' });
    return;
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    res.status(400).json({ error: 'invalid_json' });
    return;
  }

  if (
    !isPlainObject(body) ||
    typeof body.id !== 'string' ||
    typeof body.type !== 'string' ||
    typeof body.workspace !== 'string' ||
    !isPlainObject(body.data)
  ) {
    res.status(400).json({ error: 'invalid_payload' });
    return;
  }

  const { type, workspace, data } = body;

  if (!Object.hasOwn(config.pigeon.apiKeys, workspace)) {
    res.status(200).json({ ok: true });
    return;
  }

  if (type === 'message.status') {
    try {
      const db = await getDb();
      await applyStatus(db, workspace, data);
      res.status(200).json({ ok: true });
    } catch (err) {
      console.error('webhook status processing error:', err);
      res.status(500).json({ error: 'internal_error' });
    }
    return;
  }

  if (type !== 'message.inbound') {
    res.status(200).json({ ok: true });
    return;
  }

  if (
    typeof data.message_id !== 'string' ||
    data.message_id.length === 0 ||
    typeof data.from !== 'string' ||
    data.from.length === 0 ||
    typeof data.text !== 'string' ||
    typeof body.occurred_at !== 'string'
  ) {
    res.status(400).json({ error: 'invalid_inbound_data' });
    return;
  }

  const occurredAt = new Date(body.occurred_at);
  if (Number.isNaN(occurredAt.getTime())) {
    res.status(400).json({ error: 'invalid_occurred_at' });
    return;
  }

  const contact = data.from;
  const messageId = data.message_id;
  const text = data.text;

  try {
    const db = await getDb();
    const now = new Date();

    try {
      await db.collection('messages').insertOne({
        workspace,
        contact,
        direction: 'in',
        pigeonMessageId: messageId,
        text,
        occurredAt,
        createdAt: now,
      });
    } catch (err) {
      if (!isDuplicateKeyError(err)) {
        throw err;
      }
    }

    await db.collection('conversations').updateOne(
      { workspace, contact },
      {
        $setOnInsert: {
          workspace,
          contact,
          status: 'open',
          assignee: null,
          createdAt: now,
        },
        $max: { lastActivityAt: occurredAt },
      },
      { upsert: true },
    );

    await appendEvent(db, workspace, `in:${messageId}`, {
      type: 'message.inbound',
      contact,
      message_id: messageId,
    });

    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('webhook processing error:', err);
    res.status(500).json({ error: 'internal_error' });
  }
}
