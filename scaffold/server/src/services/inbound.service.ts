import type { Db } from 'mongodb';
import { conversationsCollection, messagesCollection } from '../models/collections.js';
import { appendEvent, isDuplicateKeyError } from './events.service.js';

export async function storeInboundMessage(
  db: Db,
  params: {
    workspace: string;
    contact: string;
    messageId: string;
    text: string;
    occurredAt: Date;
  },
): Promise<void> {
  const { workspace, contact, messageId, text, occurredAt } = params;
  const now = new Date();

  try {
    await messagesCollection(db).insertOne({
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
      $max: { lastActivityAt: occurredAt },
    },
    { upsert: true },
  );

  await appendEvent(db, workspace, `in:${messageId}`, {
    type: 'message.inbound',
    contact,
    message_id: messageId,
  });
}
