import type { Db } from 'mongodb';
import { countersCollection, eventsCollection } from '../models/collections.js';
import { getRedis } from '../redis.js';

interface CounterDoc {
  _id: string;
  seq: number;
}

export function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 11000
  );
}

export async function nextSeq(db: Db, workspace: string): Promise<number> {
  const result = await countersCollection<CounterDoc>(db).findOneAndUpdate(
    { _id: workspace },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' },
  );
  if (!result) {
    throw new Error(`Failed to increment counter for workspace ${workspace}`);
  }
  return result.seq;
}

export async function appendEvent(
  db: Db,
  workspace: string,
  sourceKey: string,
  frame: Record<string, unknown>,
): Promise<void> {
  const events = eventsCollection(db);
  const existing = await events.findOne(
    { workspace, sourceKey },
    { projection: { _id: 1 } },
  );
  if (existing) {
    return;
  }

  const seq = await nextSeq(db, workspace);
  try {
    await events.insertOne({
      workspace,
      seq,
      sourceKey,
      frame: { seq, ...frame },
      createdAt: new Date(),
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      return;
    }
    throw err;
  }

  try {
    await getRedis().publish(`sb:ws:${workspace}`, String(seq));
  } catch {
    // Best-effort publish; never throw because of Redis.
  }
}
