import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";
import { constraintKind, openSqlite } from "../src/db";
import { MIGRATIONS, migrate, schemaVersion } from "../src/migrations";
import { AgentCreate, MessageSend } from "../src/schemas";

describe("config", () => {
  test("defaults to a local SQLite store on loopback", () => {
    const config = loadConfig({});
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(8787);
    expect(config.databaseUrl).toBeNull();
    expect(config.apiToken).toBeNull();
  });

  test("rejects a bad DATABASE_URL, a short token and a bad port", () => {
    expect(() => loadConfig({ DATABASE_URL: "mysql://x" })).toThrow("postgres");
    expect(() => loadConfig({ API_TOKEN: "short" })).toThrow("16");
    expect(() => loadConfig({ PORT: "99999" })).toThrow("PORT");
    expect(loadConfig({ DATABASE_URL: "postgresql://u:p@h/db" }).databaseUrl).toBe("postgresql://u:p@h/db");
  });
});

describe("schemas", () => {
  test("agent defaults and strict keys", () => {
    const parsed = AgentCreate.parse({ name: " Ada ", provider: "codex", model: "gpt-5.5" });
    expect(parsed.name).toBe("Ada");
    expect(parsed.instructions).toBe("");
    expect(AgentCreate.safeParse({ name: "a", provider: "codex", model: "m", unknown: true }).success).toBe(false);
  });

  test("an agent sender needs its id", () => {
    expect(MessageSend.safeParse({ recipientAgentIds: ["a"], text: "x", senderKind: "agent" }).success).toBe(false);
    expect(MessageSend.safeParse({ recipientAgentIds: ["a"], text: "x", senderAgentId: "b" }).success).toBe(false);
    expect(MessageSend.safeParse({ recipientAgentIds: ["a"], text: "x" }).success).toBe(true);
  });
});

describe("migrations", () => {
  test("run once and are idempotent", async () => {
    const db = openSqlite(":memory:");
    expect(await migrate(db)).toEqual(MIGRATIONS.map((m) => m.version));
    expect(await migrate(db)).toEqual([]);
    expect(await schemaVersion(db)).toBe(MIGRATIONS.length);
    await db.close();
  });

  test("a failing migration rolls back with its marker", async () => {
    const db = openSqlite(":memory:");
    await migrate(db);
    const broken = [
      ...MIGRATIONS,
      {
        version: 99,
        name: "broken",
        sql: { sqlite: "CREATE TABLE t (a INT); SELECT nope FROM missing", postgres: "" },
      },
    ];
    await expect(migrate(db, broken)).rejects.toThrow();
    expect(await schemaVersion(db)).toBe(MIGRATIONS.length);
    expect(await db.all("SELECT name FROM sqlite_master WHERE name = 't'")).toEqual([]);
    await db.close();
  });
});

describe("constraintKind", () => {
  test("maps SQLite and PostgreSQL constraint errors", async () => {
    const db = openSqlite(":memory:");
    await db.run("CREATE TABLE u (a TEXT PRIMARY KEY)");
    await db.run("INSERT INTO u VALUES ('x')");
    const error = await db.run("INSERT INTO u VALUES ('x')").catch((e: unknown) => e);
    expect(constraintKind(error)).toBe("unique");
    expect(constraintKind(Object.assign(new Error("fk"), { errno: "23503" }))).toBe("foreign_key");
    expect(constraintKind(new Error("other"))).toBeNull();
    await db.close();
  });
});
