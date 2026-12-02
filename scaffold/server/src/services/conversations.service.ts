import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { config } from '../config.js';
import {
  conversationsCollection,
  countersCollection,
  eventsCollection,
  messagesCollection,
  notesCollection,
} from '../models/collections.js';
import { getRedis } from '../redis.js';
import { appendEvent, isDuplicateKeyError } from './events.service.js';

export async function getCurrentSeq(db: Db, workspace: string): Promise<number> {
  const doc = await countersCollection<{ _id: string; seq: number }>(db).findOne(
    { _id: workspace },
    { projection: { seq: 1 } },
  );
  return doc?.seq ?? 0;
}

export async function listConversations(
  db: Db,
  params: {
    workspace: string;
    limit: number;
    cursorDate?: Date;
    cursorContact?: string;
  },
) {
  const { workspace, limit, cursorDate, cursorContact } = params;
  const filter: Record<string, unknown> = { workspace };
  if (cursorDate && cursorContact !== undefined) {
    filter.$or = [
      { lastActivityAt: { $lt: cursorDate } },
      { lastActivityAt: cursorDate, contact: { $lt: cursorContact } },
    ];
  }

  const seq = await getCurrentSeq(db, workspace);

  const docs = await conversationsCollection<{
    contact: string;
    status: string;
    assignee?: string | null;
    lastActivityAt: Date;
  }>(db)
    .find(filter)
    .sort({ lastActivityAt: -1, contact: -1 })
    .limit(limit + 1)
    .toArray();

  const hasMore = docs.length > limit;
  const page = hasMore ? docs.slice(0, limit) : docs;

  const messagesCol = messagesCollection<{
    text: string;
    direction: string;
    occurredAt?: Date;
    createdAt: Date;
  }>(db);

  const conversations = await Promise.all(
    page.map(async (conv) => {
      const lastMsg = await messagesCol
        .find({ workspace, contact: conv.contact })
        .sort({ occurredAt: -1, createdAt: -1 })
        .limit(1)
        .next();

      return {
        contact: conv.contact,
        status: conv.status,
        assignee: conv.assignee ?? null,
        lastActivityAt: conv.lastActivityAt,
        last: lastMsg
          ? {
              text: lastMsg.text,
              direction: lastMsg.direction,
              at: lastMsg.occurredAt ?? lastMsg.createdAt,
            }
          : null,
      };
    }),
  );

  let nextCursor: string | null = null;
  if (hasMore && page.length > 0) {
    const lastItem = page[page.length - 1];
    nextCursor = Buffer.from(
      JSON.stringify({
        t: lastItem.lastActivityAt.toISOString(),
        c: lastItem.contact,
      }),
      'utf8',
    ).toString('base64url');
  }

  return { seq, conversations, nextCursor };
}

export async function getConversationMessages(
  db: Db,
  workspace: string,
  contact: string,
) {
  const seq = await getCurrentSeq(db, workspace);

  const conv = await conversationsCollection<{
    contact: string;
    status: string;
    assignee?: string | null;
  }>(db).findOne({ workspace, contact });

  if (!conv) {
    return null;
  }

  const rawMsgs = await messagesCollection(db)
    .aggregate([
      { $match: { workspace, contact } },
      { $addFields: { sortAt: { $ifNull: ['$occurredAt', '$createdAt'] } } },
      { $sort: { sortAt: 1, _id: 1 } },
      { $limit: 500 },
    ])
    .toArray();

  const messages = rawMsgs.map((m) => ({
    id: String(m._id),
    direction: m.direction,
    text: m.text,
    ...(m.direction === 'out' ? { status: m.status } : {}),
    clientRef: m.clientRef ?? null,
    pigeonMessageId: m.pigeonMessageId ?? null,
    at: m.occurredAt ?? m.createdAt,
  }));

  return {
    seq,
    conversation: {
      contact: conv.contact,
      status: conv.status,
      assignee: conv.assignee ?? null,
    },
    messages,
  };
}

export async function claimConversation(
  db: Db,
  workspace: string,
  contact: string,
  agent: string,
): Promise<{ ok: boolean }> {
  const now = new Date();
  const conversations = conversationsCollection(db);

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

export async function releaseConversation(
  db: Db,
  workspace: string,
  contact: string,
  agent: string,
): Promise<{ ok: boolean }> {
  const result = await conversationsCollection(db).updateOne(
    { workspace, contact, assignee: agent },
    { $set: { assignee: null } },
  );

  if (result.matchedCount === 0) {
    return { ok: false };
  }

  await appendEvent(db, workspace, `as:${contact}:${randomUUID()}`, {
    type: 'conversation.assigned',
    contact,
    assignee: null,
  });

  return { ok: true };
}

export async function setConversationStatus(
  db: Db,
  workspace: string,
  contact: string,
  status: 'open' | 'closed',
): Promise<{ found: boolean }> {
  const result = await conversationsCollection(db).updateOne(
    { workspace, contact },
    { $set: { status } },
  );

  if (result.matchedCount === 0) {
    return { found: false };
  }

  if (result.modifiedCount === 1) {
    await appendEvent(db, workspace, `cs:${contact}:${randomUUID()}`, {
      type: 'conversation.status',
      contact,
      status,
    });
  }

  return { found: true };
}

export async function resetWorkspaceData(db: Db): Promise<void> {
  await Promise.all([
    messagesCollection(db).deleteMany({}),
    conversationsCollection(db).deleteMany({}),
    eventsCollection(db).deleteMany({}),
    countersCollection(db).deleteMany({}),
    notesCollection(db).deleteMany({}),
  ]);

  const redis = getRedis();
  let cursor = '0';
  do {
    const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', 'sb:*', 'COUNT', 100);
    cursor = nextCursor;
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  } while (cursor !== '0');
}

export async function getWorkspaceSnapshot(db: Db) {
  const workspaces: Record<
    string,
    {
      contacts: Record<string, { inbound: string[]; assignee: string | null }>;
      outbound: Record<string, string>;
    }
  > = {};

  for (const workspace of Object.keys(config.pigeon.apiKeys)) {
    const [conversations, inboundMessages, outboundMessages] = await Promise.all([
      conversationsCollection<{ contact: string; assignee?: string | null }>(db)
        .find({ workspace })
        .toArray(),
      messagesCollection<{ contact: string; pigeonMessageId: string }>(db)
        .find({ workspace, direction: 'in' })
        .sort({ occurredAt: 1, pigeonMessageId: 1 })
        .toArray(),
      messagesCollection<{ clientRef: string; status: string }>(db)
        .find({ workspace, direction: 'out' })
        .toArray(),
    ]);

    const inboundByContact = new Map<string, string[]>();
    for (const msg of inboundMessages) {
      let list = inboundByContact.get(msg.contact);
      if (!list) {
        list = [];
        inboundByContact.set(msg.contact, list);
      }
      list.push(msg.pigeonMessageId);
    }

    const contacts: Record<string, { inbound: string[]; assignee: string | null }> = {};
    for (const conv of conversations) {
      contacts[conv.contact] = {
        inbound: inboundByContact.get(conv.contact) ?? [],
        assignee: conv.assignee ?? null,
      };
    }

    const outbound: Record<string, string> = {};
    for (const msg of outboundMessages) {
      outbound[msg.clientRef] = msg.status;
    }

    workspaces[workspace] = { contacts, outbound };
  }

  return { workspaces };
}
