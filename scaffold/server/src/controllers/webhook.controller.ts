import type { Request, Response } from 'express';
import { config } from '../config.js';
import { getDb } from '../db.js';
import { verifySignature } from '../lib/signature.js';
import { storeInboundMessage } from '../services/inbound.service.js';
import { applyStatus } from '../services/outbox.service.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function handlePigeonWebhook(req: Request, res: Response): Promise<void> {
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

  try {
    const db = await getDb();
    await storeInboundMessage(db, {
      workspace,
      contact: data.from,
      messageId: data.message_id,
      text: data.text,
      occurredAt,
    });
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('webhook processing error:', err);
    res.status(500).json({ error: 'internal_error' });
  }
}
