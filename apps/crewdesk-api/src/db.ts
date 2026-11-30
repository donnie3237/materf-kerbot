// A small SQL adapter over PostgreSQL (Bun.sql) and SQLite (bun:sqlite), so the repository in
// store.ts runs the same statements on both. Statements use PostgreSQL's numbered `$1` parameters;
// the SQLite adapter rewrites them to `?1`, which SQLite reads the same way.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SQL } from "bun";

export type Dialect = "postgres" | "sqlite";
export type SqlValue = string | number | boolean | null;
export type Row = { [column: string]: unknown };

export interface Db {
  readonly dialect: Dialect;
  all(sql: string, params?: readonly SqlValue[]): Promise<Row[]>;
  /** Runs a statement and returns the number of changed rows. */
  run(sql: string, params?: readonly SqlValue[]): Promise<number>;
  /** Runs `work` in one transaction. A thrown error rolls it back. */
  transaction<T>(work: (db: Db) => Promise<T>): Promise<T>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** Turns a driver error into a stable kind, so callers can answer 409 or 404 instead of 500. */
export type ConstraintKind = "unique" | "foreign_key" | "check" | "not_null";

export function constraintKind(error: unknown): ConstraintKind | null {
  if (!(error instanceof Error)) return null;
  // bun:sqlite puts SQLITE_CONSTRAINT_* in `code`; Bun.sql puts the SQLSTATE in `errno`.
  const code = "code" in error ? String(error.code) : "";
  const errno = "errno" in error ? String(error.errno) : "";
  const codes = `${code} ${errno}`;
  if (/23505|SQLITE_CONSTRAINT_(UNIQUE|PRIMARYKEY)/u.test(codes)) return "unique";
  if (/23503|SQLITE_CONSTRAINT_FOREIGNKEY/u.test(codes)) return "foreign_key";
  if (/23514|SQLITE_CONSTRAINT_CHECK/u.test(codes)) return "check";
  if (/23502|SQLITE_CONSTRAINT_NOTNULL/u.test(codes)) return "not_null";
  return null;
}

// ---------------------------------------------------------------------------------------------
// PostgreSQL

type PgQueryable = Pick<SQL, "unsafe">;

class PostgresDb implements Db {
  readonly dialect = "postgres" as const;
  readonly #sql: PgQueryable;
  readonly #root: SQL | null;

  constructor(sql: PgQueryable, root: SQL | null) {
    this.#sql = sql;
    this.#root = root;
  }

  async all(sql: string, params: readonly SqlValue[] = []): Promise<Row[]> {
    const rows: Row[] = await this.#sql.unsafe(sql, [...params]);
    return [...rows];
  }

  async run(sql: string, params: readonly SqlValue[] = []): Promise<number> {
    const result: { count?: number } = await this.#sql.unsafe(sql, [...params]);
    return Number(result.count ?? 0);
  }

  async transaction<T>(work: (db: Db) => Promise<T>): Promise<T> {
    if (this.#root === null) return work(this);
    const result: T = await this.#root.begin(async (tx) => work(new PostgresDb(tx, null)));
    return result;
  }

  async ping(): Promise<void> {
    await this.#sql.unsafe("SELECT 1");
  }

  async close(): Promise<void> {
    await this.#root?.close();
  }
}

export function openPostgres(url: string): Db {
  const sql = new SQL({ url, max: 10, idleTimeout: 30, connectionTimeout: 10 });
  return new PostgresDb(sql, sql);
}

// ---------------------------------------------------------------------------------------------
// SQLite

function sqliteStatement(sql: string): string {
  return sql.replace(/\$(\d+)/gu, "?$1");
}

/** One SQLite connection serves every request, so a lock keeps a transaction's statements together. */
class SqliteDb implements Db {
  readonly dialect = "sqlite" as const;
  readonly #db: Database;
  readonly #locked: boolean;
  #queue: Promise<void> = Promise.resolve();

  constructor(db: Database, locked: boolean) {
    this.#db = db;
    this.#locked = locked;
  }

  async #exclusive<T>(work: () => Promise<T> | T): Promise<T> {
    if (this.#locked) return work();
    const previous = this.#queue;
    let release: () => void = () => {};
    this.#queue = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  all(sql: string, params: readonly SqlValue[] = []): Promise<Row[]> {
    return this.#exclusive(() => this.#db.query<Row, SqlValue[]>(sqliteStatement(sql)).all(...params));
  }

  run(sql: string, params: readonly SqlValue[] = []): Promise<number> {
    return this.#exclusive(() => this.#db.query(sqliteStatement(sql)).run(...params).changes);
  }

  transaction<T>(work: (db: Db) => Promise<T>): Promise<T> {
    if (this.#locked) return work(this);
    return this.#exclusive(async () => {
      this.#db.run("BEGIN IMMEDIATE");
      try {
        const result = await work(new SqliteDb(this.#db, true));
        this.#db.run("COMMIT");
        return result;
      } catch (error) {
        this.#db.run("ROLLBACK");
        throw error;
      }
    });
  }

  async ping(): Promise<void> {
    await this.all("SELECT 1");
  }

  async close(): Promise<void> {
    await this.#exclusive(() => this.#db.close());
  }
}

export function openSqlite(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA foreign_keys = ON");
  db.run("PRAGMA busy_timeout = 5000");
  return new SqliteDb(db, false);
}

export function openDatabase(databaseUrl: string | null, sqlitePath: string): Db {
  return databaseUrl ? openPostgres(databaseUrl) : openSqlite(sqlitePath);
}
