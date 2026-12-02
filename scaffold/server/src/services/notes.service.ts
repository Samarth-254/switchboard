import type { Db } from 'mongodb';
import { notesCollection } from '../models/collections.js';

export interface NoteRecord {
  id: string;
  author: string;
  ciphertext: string;
  iv: string;
  createdAt: Date;
}

export async function listNotes(
  db: Db,
  workspace: string,
  contact: string,
): Promise<NoteRecord[]> {
  const docs = await notesCollection<{
    author: string;
    ciphertext: string;
    iv: string;
    createdAt: Date;
  }>(db)
    .find({ workspace, contact })
    .sort({ createdAt: 1 })
    .limit(200)
    .toArray();

  return docs.map((d) => ({
    id: String(d._id),
    author: d.author,
    ciphertext: d.ciphertext,
    iv: d.iv,
    createdAt: d.createdAt,
  }));
}

export async function createNote(
  db: Db,
  params: {
    workspace: string;
    contact: string;
    author: string;
    ciphertext: string;
    iv: string;
  },
): Promise<NoteRecord> {
  const createdAt = new Date();
  const res = await notesCollection(db).insertOne({
    workspace: params.workspace,
    contact: params.contact,
    author: params.author,
    ciphertext: params.ciphertext,
    iv: params.iv,
    createdAt,
  });

  return {
    id: String(res.insertedId),
    author: params.author,
    ciphertext: params.ciphertext,
    iv: params.iv,
    createdAt,
  };
}
