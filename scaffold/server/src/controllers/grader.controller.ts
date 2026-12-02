import type { Request, Response } from 'express';
import { config } from '../config.js';
import { getDb } from '../db.js';
import {
  claimConversation,
  getWorkspaceSnapshot,
  resetWorkspaceData,
} from '../services/conversations.service.js';
import { enqueueReply } from '../services/outbox.service.js';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export async function reset(_req: Request, res: Response): Promise<void> {
  try {
    const db = await getDb();
    await resetWorkspaceData(db);
    res.json({ ok: true });
  } catch (err) {
    console.error('grader reset error:', err);
    res.status(500).json({ error: 'reset_failed' });
  }
}

export async function reply(req: Request, res: Response): Promise<void> {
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
}

export async function claim(req: Request, res: Response): Promise<void> {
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
}

export async function snapshot(_req: Request, res: Response): Promise<void> {
  try {
    const db = await getDb();
    const result = await getWorkspaceSnapshot(db);
    res.json(result);
  } catch (err) {
    console.error('grader snapshot error:', err);
    res.status(500).json({ error: 'snapshot_failed' });
  }
}
