import type { Db } from 'mongodb';

export async function ensureIndexes(db: Db): Promise<void> {
  await Promise.all([
    db.collection('messages').createIndex(
      { workspace: 1, pigeonMessageId: 1 },
      {
        unique: true,
        partialFilterExpression: { pigeonMessageId: { $type: 'string' } },
      },
    ),
    db.collection('conversations').createIndex(
      { workspace: 1, contact: 1 },
      { unique: true },
    ),
    db.collection('events').createIndex(
      { workspace: 1, seq: 1 },
      { unique: true },
    ),
    db.collection('events').createIndex(
      { workspace: 1, sourceKey: 1 },
      { unique: true },
    ),
  ]);
}
