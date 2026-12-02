import { randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { Db } from 'mongodb';
import { requireMember, requireSession, type Session } from './auth.js';
import { claimConversation } from './conversations.js';
import { getDb } from './db.js';
import { appendEvent } from './events.js';
import { enqueueReply } from './outbox.js';

export const apiRouter = Router();

apiRouter.use(requireSession);

async function getCurrentSeq(db: Db, workspace: string): Promise<number> {
  const doc = await db
    .collection<{ _id: string; seq: number }>('counters')
    .findOne({ _id: workspace }, { projection: { seq: 1 } });
  return doc?.seq ?? 0;
}

apiRouter.get('/me', (_req, res) => {
  const session = res.locals.session as Session;
  res.json({
    sub: session.sub,
    name: session.name,
    email: session.email,
    workspaces: session.workspaces,
  });
});

apiRouter.get('/conversations', requireMember('query'), async (req, res, next) => {
  try {
    const workspace = res.locals.workspace as string;
    const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : NaN;
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(100, Math.floor(rawLimit))
        : 30;

    const filter: Record<string, unknown> = { workspace };
    if (typeof req.query.cursor === 'string' && req.query.cursor.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          Buffer.from(req.query.cursor, 'base64url').toString('utf8'),
        );
      } catch {
        res.status(400).json({ error: 'invalid_cursor' });
        return;
      }
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof (parsed as { t?: unknown }).t !== 'string' ||
        typeof (parsed as { c?: unknown }).c !== 'string'
      ) {
        res.status(400).json({ error: 'invalid_cursor' });
        return;
      }
      const cursorDate = new Date((parsed as { t: string }).t);
      const cursorContact = (parsed as { c: string }).c;
      if (Number.isNaN(cursorDate.getTime())) {
        res.status(400).json({ error: 'invalid_cursor' });
        return;
      }
      filter.$or = [
        { lastActivityAt: { $lt: cursorDate } },
        { lastActivityAt: cursorDate, contact: { $lt: cursorContact } },
      ];
    }

    const db = await getDb();
    const seq = await getCurrentSeq(db, workspace);

    const docs = await db
      .collection<{
        contact: string;
        status: string;
        assignee?: string | null;
        lastActivityAt: Date;
      }>('conversations')
      .find(filter)
      .sort({ lastActivityAt: -1, contact: -1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = docs.length > limit;
    const page = hasMore ? docs.slice(0, limit) : docs;

    const messagesCol = db.collection<{
      text: string;
      direction: string;
      occurredAt?: Date;
      createdAt: Date;
    }>('messages');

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

    res.json({ seq, conversations, nextCursor });
  } catch (err) {
    next(err);
  }
});

apiRouter.get(
  '/conversations/:contact/messages',
  requireMember('query'),
  async (req, res, next) => {
    try {
      const workspace = res.locals.workspace as string;
      const contact = req.params.contact;
      const db = await getDb();
      const seq = await getCurrentSeq(db, workspace);

      const conv = await db
        .collection<{ contact: string; status: string; assignee?: string | null }>(
          'conversations',
        )
        .findOne({ workspace, contact });

      if (!conv) {
        res.status(404).json({ error: 'not_found' });
        return;
      }

      const rawMsgs = await db
        .collection('messages')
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

      res.json({
        seq,
        conversation: {
          contact: conv.contact,
          status: conv.status,
          assignee: conv.assignee ?? null,
        },
        messages,
      });
    } catch (err) {
      next(err);
    }
  },
);

apiRouter.post(
  '/conversations/:contact/reply',
  requireMember('query'),
  async (req, res, next) => {
    try {
      const workspace = res.locals.workspace as string;
      const contact = req.params.contact;
      const body = req.body as Record<string, unknown> | undefined;
      const text = body?.text;
      const clientRef = body?.client_ref;

      if (
        typeof text !== 'string' ||
        text.length === 0 ||
        text.length > 4000 ||
        typeof clientRef !== 'string' ||
        clientRef.length === 0 ||
        clientRef.length > 100
      ) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }

      const db = await getDb();
      await enqueueReply(db, { workspace, contact, text, clientRef });
      res.status(202).json({ ok: true });
    } catch (err) {
      next(err);
    }
  },
);

apiRouter.post(
  '/conversations/:contact/claim',
  requireMember('query'),
  async (req, res, next) => {
    try {
      const workspace = res.locals.workspace as string;
      const contact = req.params.contact;
      const session = res.locals.session as Session;

      const db = await getDb();
      const result = await claimConversation(db, workspace, contact, session.sub);
      if (!result.ok) {
        res.status(409).json({ ok: false });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  },
);

apiRouter.post(
  '/conversations/:contact/release',
  requireMember('query'),
  async (req, res, next) => {
    try {
      const workspace = res.locals.workspace as string;
      const contact = req.params.contact;
      const session = res.locals.session as Session;

      const db = await getDb();
      const result = await db
        .collection('conversations')
        .updateOne(
          { workspace, contact, assignee: session.sub },
          { $set: { assignee: null } },
        );

      if (result.matchedCount === 0) {
        res.status(409).json({ ok: false });
        return;
      }

      await appendEvent(db, workspace, `as:${contact}:${randomUUID()}`, {
        type: 'conversation.assigned',
        contact,
        assignee: null,
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  },
);

async function setConversationStatus(
  req: Request,
  res: Response,
  next: NextFunction,
  status: 'open' | 'closed',
): Promise<void> {
  try {
    const workspace = res.locals.workspace as string;
    const contact = req.params.contact;
    const db = await getDb();

    const result = await db
      .collection('conversations')
      .updateOne({ workspace, contact }, { $set: { status } });

    if (result.matchedCount === 0) {
      res.status(404).json({ error: 'not_found' });
      return;
    }

    if (result.modifiedCount === 1) {
      await appendEvent(db, workspace, `cs:${contact}:${randomUUID()}`, {
        type: 'conversation.status',
        contact,
        status,
      });
    }

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

apiRouter.post(
  '/conversations/:contact/close',
  requireMember('query'),
  (req, res, next) => setConversationStatus(req, res, next, 'closed'),
);

apiRouter.post(
  '/conversations/:contact/reopen',
  requireMember('query'),
  (req, res, next) => setConversationStatus(req, res, next, 'open'),
);

apiRouter.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('api error:', err);
  res.status(500).json({ error: 'internal' });
});
