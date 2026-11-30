// Builds an API over a fresh store for each backend under test. SQLite always runs (in memory).
// PostgreSQL runs when TEST_DATABASE_URL is set: every suite gets its own new database, dropped at
// the end, so a test never sees another test's rows and never touches real data.

import { SQL } from "bun";
import type { DataApiConfig } from "../src/config";
import { type Db, openPostgres, openSqlite } from "../src/db";
import { DataApi } from "../src/http";
import { migrate } from "../src/migrations";
import { Store } from "../src/store";

export const BACKENDS: ("sqlite" | "postgres")[] = process.env.TEST_DATABASE_URL ? ["sqlite", "postgres"] : ["sqlite"];

export interface Harness {
  api: DataApi;
  store: Store;
  db: Db;
  close(): Promise<void>;
}

export function testConfig(overrides: Partial<DataApiConfig> = {}): DataApiConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    databaseUrl: null,
    sqlitePath: ":memory:",
    apiToken: null,
    corsOrigin: null,
    maxBodyBytes: 1_048_576,
    ...overrides,
  };
}

export async function openTestDb(backend: "sqlite" | "postgres"): Promise<{ db: Db; drop(): Promise<void> }> {
  if (backend === "sqlite") {
    const db = openSqlite(":memory:");
    return { db, drop: () => db.close() };
  }
  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) throw new Error("TEST_DATABASE_URL is not set");
  const name = `data_api_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = new SQL(adminUrl);
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const db = openPostgres(url.toString());
  return {
    db,
    drop: async () => {
      await db.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    },
  };
}

export async function openHarness(
  backend: "sqlite" | "postgres",
  config: DataApiConfig = testConfig(),
): Promise<Harness> {
  const { db, drop } = await openTestDb(backend);
  await migrate(db);
  const store = new Store(db);
  return { api: new DataApi(store, config), store, db, close: drop };
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface Reply {
  status: number;
  body: JsonValue;
  headers: Headers;
}

/** Sends one request to the API handler, with a JSON body when `body` is given. */
export async function call(
  api: DataApi,
  method: string,
  path: string,
  body?: JsonValue,
  headers: HeadersInit = {},
): Promise<Reply> {
  const requestHeaders = new Headers(headers);
  const init: RequestInit = { method, headers: requestHeaders };
  if (body !== undefined) {
    requestHeaders.set("content-type", "application/json");
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const response = await api.fetch(new Request(`http://api.test${path}`, init));
  const text = await response.text();
  const parsed: JsonValue = text ? JSON.parse(text) : null;
  return { status: response.status, body: parsed, headers: response.headers };
}

/** Reads a nested field of a JSON value; undefined when the path does not exist. */
export function field(value: JsonValue | Reply, ...path: (string | number)[]): JsonValue | undefined {
  let current: JsonValue | undefined = isReply(value) ? value.body : value;
  for (const key of path) {
    if (Array.isArray(current)) current = typeof key === "number" ? current[key] : undefined;
    else if (current !== null && typeof current === "object") current = current[String(key)];
    else return undefined;
  }
  return current;
}

function isReply(value: JsonValue | Reply): value is Reply {
  return value !== null && typeof value === "object" && !Array.isArray(value) && value.headers instanceof Headers;
}

export function text(value: JsonValue | Reply, ...path: (string | number)[]): string {
  const found = field(value, ...path);
  if (typeof found !== "string") throw new Error(`${path.join(".")} is not a string: ${JSON.stringify(found)}`);
  return found;
}

export function num(value: JsonValue | Reply, ...path: (string | number)[]): number {
  const found = field(value, ...path);
  if (typeof found !== "number") throw new Error(`${path.join(".")} is not a number: ${JSON.stringify(found)}`);
  return found;
}

/** The items of a list reply (`data`), or of the array at `path`. */
export function items(value: JsonValue | Reply, ...path: (string | number)[]): JsonValue[] {
  const found = field(value, ...(path.length ? path : ["data"]));
  if (!Array.isArray(found)) throw new Error(`${path.join(".") || "data"} is not an array`);
  return found;
}

/** One field of every item of a list reply. */
export function pluck(value: JsonValue | Reply, key: string): (JsonValue | undefined)[] {
  return items(value).map((item) => field(item, key));
}
