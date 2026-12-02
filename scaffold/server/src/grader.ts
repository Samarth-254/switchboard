import { Router } from 'express';
import { config } from './config.js';
import { claimConversation } from './conversations.js';
import { getDb } from './db.js';
import { enqueueReply } from './outbox.js';
import { getRedis } from './redis.js';

export const graderRouter = Router();

graderRouter.use((req, res, next) => {
  const token = req.get('x-grader-token');
  if (!token || token !== config.graderToken) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
});

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

graderRouter.post('/reset', async (_req, res) => {
  try {
    const db = await getDb();
    await Promise.all([
      db.collection('messages').deleteMany({}),
      db.collection('conversations').deleteMany({}),
      db.collection('events').deleteMany({}),
      db.collection('counters').deleteMany({}),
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

    res.json({ ok: true });
  } catch (err) {
    console.error('grader reset error:', err);
    res.status(500).json({ error: 'reset_failed' });
  }
});

graderRouter.post('/reply', async (req, res) => {
  const body = req.body as Record<string, unknown> | undefined;
  const workspace = body?.workspace;
  const contact = body?.contact;
  const text = body?.text;
  const clientRef = body?.client_ref;

  if (
    !isNonEmptyString(workspace) ||
    !isNonEmptyString(contact) ||
    !isNonEmptyString(text) ||
    !isNonEmptyString(clientRef)
  ) {
    res.status(400).json({ error: 'invalid_payload' });
    return;
  }

  if (!Object.hasOwn(config.pigeon.apiKeys, workspace)) {
    res.status(404).json({ error: 'unknown_workspace' });
    return;
  }

  try {
    const db = await getDb();
    await enqueueReply(db, { workspace, contact, text, clientRef });
    res.status(202).json({ ok: true });
  } catch (err) {
    console.error('grader reply error:', err);
    res.status(500).json({ error: 'reply_failed' });
  }
});

graderRouter.post('/claim', async (req, res) => {
  const body = req.body as Record<string, unknown> | undefined;
  const workspace = body?.workspace;
  const contact = body?.contact;
  const agent = body?.agent;

  if (
    !isNonEmptyString(workspace) ||
    !isNonEmptyString(contact) ||
    !isNonEmptyString(agent)
  ) {
    res.status(400).json({ error: 'invalid_payload' });
    return;
  }

  if (!Object.hasOwn(config.pigeon.apiKeys, workspace)) {
    res.status(404).json({ error: 'unknown_workspace' });
    return;
  }

  try {
    const db = await getDb();
    const result = await claimConversation(db, workspace, contact, agent);
    if (!result.ok) {
      res.status(409).json({ ok: false });
      return;
    }
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('grader claim error:', err);
    res.status(500).json({ error: 'claim_failed' });
  }
});

graderRouter.get('/snapshot', async (_req, res) => {
  try {
    const db = await getDb();
    const workspaces: Record<
      string,
      {
        contacts: Record<string, { inbound: string[]; assignee: string | null }>;
        outbound: Record<string, string>;
      }
    > = {};

    for (const workspace of Object.keys(config.pigeon.apiKeys)) {
      const [conversations, inboundMessages, outboundMessages] = await Promise.all([
        db
          .collection<{ contact: string; assignee?: string | null }>('conversations')
          .find({ workspace })
          .toArray(),
        db
          .collection<{ contact: string; pigeonMessageId: string }>('messages')
          .find({ workspace, direction: 'in' })
          .sort({ occurredAt: 1, pigeonMessageId: 1 })
          .toArray(),
        db
          .collection<{ clientRef: string; status: string }>('messages')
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

      workspaces[workspace] = {
        contacts,
        outbound,
      };
    }

    res.json({ workspaces });
  } catch (err) {
    console.error('grader snapshot error:', err);
    res.status(500).json({ error: 'snapshot_failed' });
  }
});
