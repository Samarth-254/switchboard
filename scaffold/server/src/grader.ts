import { Router } from 'express';
import { config } from './config.js';
import { getDb } from './db.js';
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

graderRouter.get('/snapshot', async (_req, res) => {
  try {
    const db = await getDb();
    const workspaces: Record<
      string,
      {
        contacts: Record<string, { inbound: string[]; assignee: string | null }>;
        outbound: Record<string, never>;
      }
    > = {};

    for (const workspace of Object.keys(config.pigeon.apiKeys)) {
      const [conversations, inboundMessages] = await Promise.all([
        db
          .collection<{ contact: string; assignee?: string | null }>('conversations')
          .find({ workspace })
          .toArray(),
        db
          .collection<{ contact: string; pigeonMessageId: string }>('messages')
          .find({ workspace, direction: 'in' })
          .sort({ occurredAt: 1, pigeonMessageId: 1 })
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

      workspaces[workspace] = {
        contacts,
        outbound: {},
      };
    }

    res.json({ workspaces });
  } catch (err) {
    console.error('grader snapshot error:', err);
    res.status(500).json({ error: 'snapshot_failed' });
  }
});
