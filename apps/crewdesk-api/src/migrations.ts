// Schema migrations of the crewdesk API. Each entry runs once, in order, inside one transaction with
// its `schema_migrations` marker. Never edit a migration that has shipped: append the next version.
// Both dialects keep the same tables and columns; only the types differ (TIMESTAMPTZ and BOOLEAN
// in PostgreSQL, ISO-8601 TEXT and 0/1 INTEGER in SQLite).

import type { Db, Dialect } from "./db";

export interface Migration {
  version: number;
  name: string;
  sql: { [dialect in Dialect]: string };
}

function schemaV1(dialect: Dialect): string {
  const ts = dialect === "postgres" ? "TIMESTAMPTZ" : "TEXT";
  const bool = dialect === "postgres" ? "BOOLEAN" : "INTEGER";
  const no = dialect === "postgres" ? "FALSE" : "0";
  const bigint = dialect === "postgres" ? "BIGINT" : "INTEGER";
  return `
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      reasoning_effort TEXT,
      instructions TEXT NOT NULL DEFAULT '',
      workspace_path TEXT NOT NULL DEFAULT '',
      archived ${bool} NOT NULL DEFAULT ${no},
      created_at ${ts} NOT NULL,
      updated_at ${ts} NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS agents_name ON agents (name);

    CREATE TABLE IF NOT EXISTS agent_queues (
      agent_id TEXT PRIMARY KEY REFERENCES agents (id) ON DELETE CASCADE,
      paused ${bool} NOT NULL DEFAULT ${no},
      updated_at ${ts} NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_tasks (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
      origin TEXT NOT NULL CHECK (origin IN ('user', 'agent')),
      title TEXT NOT NULL,
      outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed', 'failed', 'interrupted')),
      error TEXT,
      created_at ${ts} NOT NULL,
      updated_at ${ts} NOT NULL,
      closed_at ${ts}
    );
    CREATE INDEX IF NOT EXISTS agent_tasks_agent ON agent_tasks (agent_id, id);

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      recipient_agent_id TEXT NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
      sender_kind TEXT NOT NULL CHECK (sender_kind IN ('user', 'agent', 'system')),
      sender_agent_id TEXT REFERENCES agents (id) ON DELETE SET NULL,
      task_id TEXT REFERENCES agent_tasks (id) ON DELETE SET NULL,
      reply_to_message_id TEXT REFERENCES messages (id) ON DELETE SET NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued', 'delivered', 'completed', 'failed', 'cancelled')),
      error TEXT,
      created_at ${ts} NOT NULL,
      updated_at ${ts} NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_queue ON messages (recipient_agent_id, status, id);

    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      instructions TEXT NOT NULL DEFAULT '',
      lead_agent_id TEXT REFERENCES agents (id) ON DELETE SET NULL,
      archived ${bool} NOT NULL DEFAULT ${no},
      revision INTEGER NOT NULL DEFAULT 1,
      created_at ${ts} NOT NULL,
      updated_at ${ts} NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS channels_name ON channels (name);

    CREATE TABLE IF NOT EXISTS channel_members (
      channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      PRIMARY KEY (channel_id, agent_id)
    );

    CREATE TABLE IF NOT EXISTS channel_tasks (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
      parent_task_id TEXT REFERENCES channel_tasks (id) ON DELETE SET NULL,
      owner_agent_id TEXT REFERENCES agents (id) ON DELETE SET NULL,
      instruction TEXT NOT NULL,
      expected_result TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'waiting', 'paused', 'completed', 'failed', 'cancelled')),
      error TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at ${ts} NOT NULL,
      updated_at ${ts} NOT NULL
    );
    CREATE INDEX IF NOT EXISTS channel_tasks_channel ON channel_tasks (channel_id, id);

    CREATE TABLE IF NOT EXISTS channel_messages (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
      sequence ${bigint} NOT NULL,
      author_kind TEXT NOT NULL CHECK (author_kind IN ('member', 'agent', 'coordinator')),
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      task_id TEXT REFERENCES channel_tasks (id) ON DELETE SET NULL,
      text TEXT NOT NULL,
      created_at ${ts} NOT NULL,
      UNIQUE (channel_id, sequence)
    );

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      owner_kind TEXT NOT NULL CHECK (owner_kind IN ('agent', 'channel', 'message', 'channel_message', 'task')),
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      mime_type TEXT,
      size_bytes ${bigint},
      sha256 TEXT,
      created_at ${ts} NOT NULL
    );
    CREATE INDEX IF NOT EXISTS attachments_owner ON attachments (owner_kind, owner_id, id);
  `;
}

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "core-schema", sql: { postgres: schemaV1("postgres"), sqlite: schemaV1("sqlite") } },
];

const MARKER_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )
`;

function statements(sql: string): string[] {
  return sql
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Applies every pending migration and returns the versions it applied. Safe to run concurrently. */
export async function migrate(db: Db, migrations: readonly Migration[] = MIGRATIONS): Promise<number[]> {
  await db.run(MARKER_TABLE);
  const applied: number[] = [];
  for (const migration of migrations) {
    const ran = await db.transaction(async (tx) => {
      // Two API processes that start together take turns here instead of racing.
      if (tx.dialect === "postgres") await tx.all("SELECT pg_advisory_xact_lock(727274)");
      const done = await tx.all("SELECT version FROM schema_migrations WHERE version = $1", [migration.version]);
      if (done.length > 0) return false;
      for (const statement of statements(migration.sql[tx.dialect])) await tx.run(statement);
      await tx.run("INSERT INTO schema_migrations (version, name, applied_at) VALUES ($1, $2, $3)", [
        migration.version,
        migration.name,
        new Date().toISOString(),
      ]);
      return true;
    });
    if (ran) applied.push(migration.version);
  }
  return applied;
}

export async function schemaVersion(db: Db): Promise<number> {
  const rows = await db.all("SELECT MAX(version) AS version FROM schema_migrations");
  return Number(rows[0]?.version ?? 0);
}
