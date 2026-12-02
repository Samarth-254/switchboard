import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { appendEvent, isDuplicateKeyError } from './events.js';

export async function claimConversation(
  db: Db,
  workspace: string,
  contact: string,
  agent: string,
): Promise<{ ok: boolean }> {
  const now = new Date();
  const conversations = db.collection('conversations');

  try {
    await conversations.updateOne(
      { workspace, contact },
      {
        $setOnInsert: {
          workspace,
          contact,
          status: 'open',
          assignee: null,
          createdAt: now,
          lastActivityAt: now,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    if (!isDuplicateKeyError(err)) {
      throw err;
    }
  }

  const result = await conversations.updateOne(
    { workspace, contact, assignee: { $in: [null, agent] } },
    { $set: { assignee: agent } },
  );

  if (result.matchedCount === 0) {
    return { ok: false };
  }

  if (result.modifiedCount === 1) {
    await appendEvent(db, workspace, `as:${contact}:${randomUUID()}`, {
      type: 'conversation.assigned',
      contact,
      assignee: agent,
    });
  }

  return { ok: true };
}
