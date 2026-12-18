import { DatabaseSync } from "node:sqlite";

export type Conversation = {
  id: string;
  createdAt: string;
  updatedAt: string;
};

export function openConversations(filename: string) {
  const db = new DatabaseSync(filename, { timeout: 5_000 });
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS conversations_recent ON conversations(updatedAt DESC);
    `);
    const save = db.prepare(`
      INSERT INTO conversations (id, createdAt, updatedAt) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET updatedAt = max(excluded.updatedAt, conversations.updatedAt)
    `);
    const byId = db.prepare("SELECT * FROM conversations WHERE id = ?");
    const recent = db.prepare("SELECT * FROM conversations ORDER BY updatedAt DESC, rowid DESC LIMIT ?");
    return {
      record(id: string, at = new Date().toISOString()) {
        save.run(id, at, at);
      },
      get(id: string) {
        return byId.get(id) as Conversation | undefined;
      },
      list(limit = 20) {
        return recent.all(limit) as Conversation[];
      },
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export type ConversationStore = ReturnType<typeof openConversations>;
