import type { Db } from 'mongodb';
import {
  conversationsCollection,
  eventsCollection,
  messagesCollection,
  notesCollection,
} from './collections.js';

export async function ensureIndexes(db: Db): Promise<void> {
  await Promise.all([
    messagesCollection(db).createIndex(
      { workspace: 1, pigeonMessageId: 1 },
      {
        unique: true,
        partialFilterExpression: { pigeonMessageId: { $type: 'string' } },
      },
    ),
    messagesCollection(db).createIndex(
      { workspace: 1, clientRef: 1 },
      {
        unique: true,
        partialFilterExpression: { clientRef: { $type: 'string' } },
      },
    ),
    messagesCollection(db).createIndex({ direction: 1, rank: 1, nextAttemptAt: 1 }),
    conversationsCollection(db).createIndex(
      { workspace: 1, contact: 1 },
      { unique: true },
    ),
    eventsCollection(db).createIndex(
      { workspace: 1, seq: 1 },
      { unique: true },
    ),
    eventsCollection(db).createIndex(
      { workspace: 1, sourceKey: 1 },
      { unique: true },
    ),
    notesCollection(db).createIndex({ workspace: 1, contact: 1, createdAt: 1 }),
  ]);
}
