import type { ObjectId } from 'mongodb';
import { config } from '../config.js';

export interface OutboxMessage {
  _id: ObjectId;
  workspace: string;
  contact: string;
  clientRef: string;
  text: string;
  attempts: number;
}

export type PigeonResult =
  | { kind: 'ok'; id: string }
  | { kind: 'rate'; retryAfterMs: number }
  | { kind: 'retry' }
  | { kind: 'dead' };

export async function sendToPigeon(
  workspace: string,
  msg: OutboxMessage,
): Promise<PigeonResult> {
  const apiKey = config.pigeon.apiKeys[workspace];
  try {
    const res = await fetch(`${config.pigeon.url}/v1/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': msg.clientRef,
      },
      body: JSON.stringify({
        to: msg.contact,
        text: msg.text,
        client_ref: msg.clientRef,
      }),
      signal: AbortSignal.timeout(8000),
    });

    if (res.status === 200) {
      const body = (await res.json()) as { id?: string };
      return { kind: 'ok', id: body.id ?? '' };
    }

    if (res.status === 429) {
      const raw = res.headers.get('retry-after');
      const parsed = raw ? Number(raw) : NaN;
      const secs = Number.isFinite(parsed) ? parsed : 1;
      return { kind: 'rate', retryAfterMs: Math.max(1000, Math.ceil(secs * 1000)) };
    }

    if (res.status >= 500) {
      return { kind: 'retry' };
    }

    return { kind: 'dead' };
  } catch {
    return { kind: 'retry' };
  }
}
