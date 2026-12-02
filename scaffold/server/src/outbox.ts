import type { Db, ObjectId } from 'mongodb';
import { config } from './config.js';
import { appendEvent, isDuplicateKeyError } from './events.js';
import { getRedis } from './redis.js';

export const RANK = {
  queued: 0,
  sent: 1,
  delivered: 2,
  failed: 2,
} as const;

type TerminalOrSentStatus = 'sent' | 'delivered' | 'failed';

export interface OutboxMessage {
  _id: ObjectId;
  workspace: string;
  contact: string;
  clientRef: string;
  text: string;
  attempts: number;
}

const TAKE_TOKEN_LUA = `
local key = KEYS[1]
local cap = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local t = redis.call('TIME')
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local vals = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(vals[1])
local ts = tonumber(vals[2])
if tokens == nil or ts == nil then
  tokens = cap
  ts = nowMs
else
  local elapsed = math.max(0, nowMs - ts)
  tokens = math.min(cap, tokens + (elapsed * rate) / 1000)
  ts = nowMs
end
if tokens >= 1 then
  tokens = tokens - 1
  redis.call('HMSET', key, 'tokens', tokens, 'ts', ts)
  redis.call('PEXPIRE', key, 10000)
  return 0
else
  redis.call('HMSET', key, 'tokens', tokens, 'ts', ts)
  redis.call('PEXPIRE', key, 10000)
  local waitMs = math.ceil((1 - tokens) * 1000 / rate)
  if waitMs < 1 then waitMs = 1 end
  return waitMs
end
`;

const SET_COOLDOWN_LUA = `
local key = KEYS[1]
local ms = math.ceil(tonumber(ARGV[1]))
if ms <= 0 then return 0 end
local cur = redis.call('PTTL', key)
if cur < ms then
  redis.call('SET', key, '1', 'PX', ms)
end
return 1
`;

export function backoffMs(attempts: number): number {
  const base = Math.min(4000, 500 * Math.pow(2, attempts));
  const jitter = Math.floor(Math.random() * 251);
  return base + jitter;
}

export async function enqueueReply(
  db: Db,
  params: { workspace: string; contact: string; text: string; clientRef: string },
): Promise<void> {
  const { workspace, contact, text, clientRef } = params;
  const now = new Date();

  try {
    await db.collection('messages').insertOne({
      workspace,
      contact,
      direction: 'out',
      clientRef,
      text,
      status: 'queued',
      rank: RANK.queued,
      attempts: 0,
      submitted: false,
      pigeonId: null,
      nextAttemptAt: now,
      leaseUntil: null,
      createdAt: now,
    });
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }

  try {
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
        $max: { lastActivityAt: now },
      },
      { upsert: true },
    );
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }

  await appendEvent(db, workspace, `out:${clientRef}`, {
    type: 'message.outbound',
    contact,
    client_ref: clientRef,
    status: 'queued',
  });
}

function isStatusValue(value: unknown): value is TerminalOrSentStatus {
  return value === 'sent' || value === 'delivered' || value === 'failed';
}

export async function applyStatus(
  db: Db,
  workspace: string,
  data: Record<string, unknown>,
): Promise<void> {
  const clientRef = data.client_ref;
  const status = data.status;

  if (typeof clientRef !== 'string' || !clientRef || !isStatusValue(status)) {
    return;
  }

  const newRank = RANK[status];
  const pigeonId = typeof data.message_id === 'string' ? data.message_id : null;
  const messages = db.collection('messages');

  await messages.updateOne(
    { workspace, clientRef, rank: { $lt: newRank } },
    { $set: { status, rank: newRank, pigeonId } },
  );

  const msg = await messages.findOne<{ contact: string; status: string }>(
    { workspace, clientRef },
    { projection: { contact: 1, status: 1 } },
  );

  if (msg && msg.status === status) {
    await appendEvent(db, workspace, `st:${clientRef}:${status}`, {
      type: 'message.status',
      contact: msg.contact,
      client_ref: clientRef,
      status,
    });
  }
}

export async function takeToken(workspace: string): Promise<number> {
  const res = await getRedis().eval(TAKE_TOKEN_LUA, 1, `sb:rl:${workspace}`, 8, 4);
  return Number(res);
}

export async function cooldownLeftMs(workspace: string): Promise<number> {
  const pttl = await getRedis().pttl(`sb:cd:${workspace}`);
  return pttl > 0 ? pttl : 0;
}

export async function setCooldown(workspace: string, ms: number): Promise<void> {
  await getRedis().eval(SET_COOLDOWN_LUA, 1, `sb:cd:${workspace}`, ms);
}

type PigeonResult =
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

export async function claimDue(
  db: Db,
  workspace: string,
): Promise<OutboxMessage | null> {
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + 20_000);
  return db.collection<OutboxMessage>('messages').findOneAndUpdate(
    {
      workspace,
      direction: 'out',
      rank: 0,
      submitted: false,
      nextAttemptAt: { $lte: now },
      $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }],
    },
    { $set: { leaseUntil } },
    { sort: { createdAt: 1 }, returnDocument: 'after' },
  );
}

export async function processOne(
  db: Db,
  workspace: string,
  msg: OutboxMessage,
): Promise<void> {
  const messages = db.collection('messages');

  const cooldown = await cooldownLeftMs(workspace);
  const wait = cooldown > 0 ? 0 : await takeToken(workspace);
  if (cooldown > 0 || wait > 0) {
    const delay = Math.max(wait, cooldown, 100);
    await messages.updateOne(
      { _id: msg._id },
      { $set: { leaseUntil: null, nextAttemptAt: new Date(Date.now() + delay) } },
    );
    return;
  }

  const result = await sendToPigeon(workspace, msg);

  if (result.kind === 'ok') {
    await messages.updateOne(
      { _id: msg._id },
      { $set: { submitted: true, pigeonId: result.id, leaseUntil: null } },
    );
    return;
  }

  if (result.kind === 'rate') {
    await setCooldown(workspace, result.retryAfterMs);
    await messages.updateOne(
      { _id: msg._id },
      {
        $set: {
          leaseUntil: null,
          nextAttemptAt: new Date(Date.now() + result.retryAfterMs),
        },
      },
    );
    return;
  }

  if (result.kind === 'retry') {
    const attempts = (msg.attempts ?? 0) + 1;
    const delay = backoffMs(attempts);
    await setCooldown(workspace, delay);
    await messages.updateOne(
      { _id: msg._id },
      {
        $set: {
          attempts,
          leaseUntil: null,
          nextAttemptAt: new Date(Date.now() + delay),
        },
      },
    );
    return;
  }

  // dead (non-429 4xx)
  await messages.updateOne(
    { _id: msg._id, rank: { $lt: RANK.failed } },
    { $set: { status: 'failed', rank: RANK.failed, leaseUntil: null } },
  );
  await messages.updateOne(
    { _id: msg._id, leaseUntil: { $ne: null } },
    { $set: { leaseUntil: null } },
  );

  const updated = await messages.findOne<{ contact: string; status: string }>(
    { _id: msg._id },
    { projection: { contact: 1, status: 1 } },
  );
  if (updated && updated.status === 'failed') {
    await appendEvent(db, workspace, `st:${msg.clientRef}:failed`, {
      type: 'message.status',
      contact: updated.contact,
      client_ref: msg.clientRef,
      status: 'failed',
    });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function startWorker(db: Db): () => void {
  let stopped = false;
  const workspaces = Object.keys(config.pigeon.apiKeys);

  const loop = async () => {
    while (!stopped) {
      try {
        let didWork = false;
        for (const ws of workspaces) {
          if (stopped) break;
          if ((await cooldownLeftMs(ws)) > 0) continue;
          const msg = await claimDue(db, ws);
          if (msg) {
            didWork = true;
            await processOne(db, ws, msg);
          }
        }
        if (!didWork && !stopped) {
          await sleep(200);
        }
      } catch (err) {
        console.error('outbox worker error:', err);
        if (!stopped) {
          await sleep(500);
        }
      }
    }
  };

  for (let i = 0; i < 4; i++) {
    void loop();
  }

  return () => {
    stopped = true;
  };
}
