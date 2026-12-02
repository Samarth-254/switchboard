import type { Db } from 'mongodb';
import { backoffMs, RANK } from '../lib/ranks.js';
import { conversationsCollection, messagesCollection } from '../models/collections.js';
import { appendEvent, isDuplicateKeyError } from './events.service.js';
import { sendToPigeon, type OutboxMessage } from './pigeon.client.js';
import { cooldownLeftMs, setCooldown, takeToken } from './rateLimit.service.js';

type TerminalOrSentStatus = 'sent' | 'delivered' | 'failed';

export async function enqueueReply(
  db: Db,
  params: { workspace: string; contact: string; text: string; clientRef: string },
): Promise<void> {
  const { workspace, contact, text, clientRef } = params;
  const now = new Date();

  try {
    await messagesCollection(db).insertOne({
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
    await conversationsCollection(db).updateOne(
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
  const messages = messagesCollection(db);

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

export async function claimDue(
  db: Db,
  workspace: string,
): Promise<OutboxMessage | null> {
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + 20_000);
  return messagesCollection<OutboxMessage>(db).findOneAndUpdate(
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
  const messages = messagesCollection(db);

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
