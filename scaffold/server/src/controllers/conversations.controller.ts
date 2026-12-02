import type { NextFunction, Request, Response } from 'express';
import { getDb } from '../db.js';
import type { Session } from '../services/auth.service.js';
import {
  claimConversation,
  getConversationMessages,
  listConversations,
  releaseConversation,
  setConversationStatus,
} from '../services/conversations.service.js';
import { enqueueReply } from '../services/outbox.service.js';
import { createNote, listNotes } from '../services/notes.service.js';

export async function list(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const workspace = res.locals.workspace as string;
    const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : NaN;
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(100, Math.floor(rawLimit))
        : 30;

    let cursorDate: Date | undefined;
    let cursorContact: string | undefined;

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
      const d = new Date((parsed as { t: string }).t);
      const c = (parsed as { c: string }).c;
      if (Number.isNaN(d.getTime())) {
        res.status(400).json({ error: 'invalid_cursor' });
        return;
      }
      cursorDate = d;
      cursorContact = c;
    }

    const db = await getDb();
    const result = await listConversations(db, {
      workspace,
      limit,
      cursorDate,
      cursorContact,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

export async function messages(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const workspace = res.locals.workspace as string;
    const contact = req.params.contact;
    const db = await getDb();
    const result = await getConversationMessages(db, workspace, contact);
    if (!result) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json(result);
  } catch (err) {
    next(err);
  }
}

export async function reply(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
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
}

export async function claim(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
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
}

export async function release(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const workspace = res.locals.workspace as string;
    const contact = req.params.contact;
    const session = res.locals.session as Session;
    const db = await getDb();
    const result = await releaseConversation(db, workspace, contact, session.sub);
    if (!result.ok) {
      res.status(409).json({ ok: false });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

export async function close(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const workspace = res.locals.workspace as string;
    const contact = req.params.contact;
    const db = await getDb();
    const result = await setConversationStatus(db, workspace, contact, 'closed');
    if (!result.found) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

export async function reopen(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const workspace = res.locals.workspace as string;
    const contact = req.params.contact;
    const db = await getDb();
    const result = await setConversationStatus(db, workspace, contact, 'open');
    if (!result.found) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
}

export async function notes(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const workspace = res.locals.workspace as string;
    const contact = req.params.contact;
    const db = await getDb();
    const items = await listNotes(db, workspace, contact);
    res.json({ notes: items });
  } catch (err) {
    next(err);
  }
}

export async function addNote(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const workspace = res.locals.workspace as string;
    const contact = req.params.contact;
    const session = res.locals.session as Session;
    const body = req.body as Record<string, unknown> | undefined;
    const ciphertext = body?.ciphertext;
    const iv = body?.iv;

    if (
      typeof ciphertext !== 'string' ||
      ciphertext.length === 0 ||
      ciphertext.length > 16000 ||
      typeof iv !== 'string' ||
      iv.length === 0 ||
      iv.length > 64
    ) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }

    const db = await getDb();
    const note = await createNote(db, {
      workspace,
      contact,
      author: session.name || session.sub,
      ciphertext,
      iv,
    });
    res.status(201).json({ note });
  } catch (err) {
    next(err);
  }
}
