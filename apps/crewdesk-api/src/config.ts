// Environment configuration of the crewdesk API. Every value has a safe local default, so
// `bun src/server.ts` works with no environment at all: it listens on loopback and keeps its data
// in a local SQLite file. Setting DATABASE_URL switches the store to PostgreSQL.

export interface DataApiConfig {
  host: string;
  port: number;
  /** postgres:// or postgresql:// URL. When set, PostgreSQL is the store. */
  databaseUrl: string | null;
  /** SQLite file used when DATABASE_URL is not set. `:memory:` keeps nothing on disk. */
  sqlitePath: string;
  /** When set, every /api/* request needs `Authorization: Bearer <token>`. */
  apiToken: string | null;
  /** Value of Access-Control-Allow-Origin. Null sends no CORS headers. */
  corsOrigin: string | null;
  /** Largest accepted request body in bytes. */
  maxBodyBytes: number;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function optional(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = optional(env, name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): DataApiConfig {
  const databaseUrl = optional(env, "DATABASE_URL");
  if (databaseUrl !== null && !/^postgres(ql)?:\/\//u.test(databaseUrl)) {
    throw new Error("DATABASE_URL must be a postgres:// or postgresql:// URL");
  }
  const apiToken = optional(env, "API_TOKEN");
  if (apiToken !== null && apiToken.length < 16) throw new Error("API_TOKEN must have at least 16 characters");
  return {
    host: optional(env, "HOST") ?? "127.0.0.1",
    port: integer(env, "PORT", 8787, 0, 65535),
    databaseUrl,
    sqlitePath: optional(env, "SQLITE_PATH") ?? "./data/crewdesk.db",
    apiToken,
    corsOrigin: optional(env, "CORS_ORIGIN"),
    maxBodyBytes: integer(env, "MAX_BODY_BYTES", 1_048_576, 1024, 64 * 1_048_576),
  };
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}
