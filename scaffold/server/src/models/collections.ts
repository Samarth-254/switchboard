import type { Collection, Db, Document } from 'mongodb';

export const COLLECTIONS = {
  messages: 'messages',
  conversations: 'conversations',
  events: 'events',
  counters: 'counters',
  notes: 'notes',
} as const;

export function messagesCollection<T extends Document = Document>(db: Db): Collection<T> {
  return db.collection<T>(COLLECTIONS.messages);
}

export function conversationsCollection<T extends Document = Document>(db: Db): Collection<T> {
  return db.collection<T>(COLLECTIONS.conversations);
}

export function eventsCollection<T extends Document = Document>(db: Db): Collection<T> {
  return db.collection<T>(COLLECTIONS.events);
}

export function countersCollection<T extends Document = Document>(db: Db): Collection<T> {
  return db.collection<T>(COLLECTIONS.counters);
}

export function notesCollection<T extends Document = Document>(db: Db): Collection<T> {
  return db.collection<T>(COLLECTIONS.notes);
}
