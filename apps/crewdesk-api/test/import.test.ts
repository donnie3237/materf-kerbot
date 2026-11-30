import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { importOpenBot } from "../src/import-openbot";
import { migrate } from "../src/migrations";
import { Store } from "../src/store";
import { BACKENDS, openTestDb } from "./harness";

// A minimal copy of the desktop database tables that the importer reads (migrations 8, 18 and 38
// of src/backend/migrations).
function desktopFixture(): Database {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE projection_agents (agent_id TEXT PRIMARY KEY, thread_id TEXT, model TEXT NOT NULL, updated_at TEXT,
    sort_order INTEGER NOT NULL, agent_json TEXT NOT NULL, last_event_sequence INTEGER NOT NULL)`);
  db.run(`CREATE TABLE projection_agent_tasks (task_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    origin TEXT NOT NULL, title TEXT NOT NULL, outcome TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    closed_at TEXT, last_event_sequence INTEGER NOT NULL)`);
  db.run("CREATE TABLE projection_channels (channel_id TEXT PRIMARY KEY, channel_json TEXT NOT NULL)");
  db.run(
    "CREATE TABLE projection_channel_tasks (task_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, task_json TEXT NOT NULL)",
  );
  db.run(`CREATE TABLE projection_channel_messages (channel_id TEXT NOT NULL, message_id TEXT NOT NULL, sequence INTEGER NOT NULL,
    message_json TEXT NOT NULL, PRIMARY KEY(channel_id, message_id))`);
  const agent = db.query("INSERT INTO projection_agents VALUES (?, NULL, ?, ?, 0, ?, 1)");
  agent.run(
    "ag1",
    "gpt-5.5",
    "2026-11-01T00:00:00.000Z",
    JSON.stringify({ id: "ag1", name: "Codex", provider: "codex", workspacePath: "/w/1" }),
  );
  agent.run(
    "ag2",
    "claude-opus-5",
    null,
    JSON.stringify({ id: "ag2", name: "Codex", provider: "claude", hiddenAt: "2026-11-02" }),
  );
  db.run(`INSERT INTO projection_agent_tasks VALUES ('t1', 'ag1', 'th1', 'agent', 'Build', 'completed', NULL,
    '2026-11-01T00:00:00Z', '2026-11-01T01:00:00Z', '2026-11-01T02:00:00Z', 1)`);
  db.run("INSERT INTO projection_channels VALUES ('ch1', ?)", [
    JSON.stringify({
      id: "ch1",
      name: "general",
      title: "",
      instructions: "",
      members: [{ agentId: "ag1" }, { agentId: "gone" }],
      leadAgentId: "ag1",
      archived: false,
      revision: 3,
      createdAt: "2026-11-01T00:00:00Z",
    }),
  ]);
  db.run("INSERT INTO projection_channel_tasks VALUES ('ct2', 'ch1', ?)", [
    JSON.stringify({ parentTaskId: "ct1", ownerAgentId: "ag1", instruction: "child", state: "running", revision: 2 }),
  ]);
  db.run("INSERT INTO projection_channel_tasks VALUES ('ct1', 'ch1', ?)", [
    JSON.stringify({ parentTaskId: null, ownerAgentId: null, instruction: "root", state: "weird-state" }),
  ]);
  db.run("INSERT INTO projection_channel_messages VALUES ('ch1', 'm1', 1, ?)", [
    JSON.stringify({
      author: { kind: "member", id: "u", name: "You" },
      taskId: "ct1",
      message: { text: "hi", createdAt: "2026-11-01T00:00:01Z" },
    }),
  ]);
  return db;
}

for (const backend of BACKENDS) {
  describe(`OpenBot import into ${backend}`, () => {
    let target: Awaited<ReturnType<typeof openTestDb>>;
    beforeAll(async () => {
      target = await openTestDb(backend);
      await migrate(target.db);
    });
    afterAll(async () => {
      await target.drop();
    });

    test("copies the desktop rows once and keeps names unique", async () => {
      const source = desktopFixture();
      const counts = await importOpenBot(source, target.db);
      expect(counts).toEqual({ agents: 2, agentTasks: 1, channels: 1, channelTasks: 2, channelMessages: 1 });
      const store = new Store(target.db);
      const agents = await store.listAgents({ limit: 50, archived: "all" });
      expect(agents.data.map((a) => a.name).sort()).toEqual(["Codex", "Codex (ag2)"]);
      expect((await store.getAgent("ag2")).archived).toBe(true);
      expect((await store.getAgentTask("t1")).closed).toBe(true);
      const channel = await store.getChannel("ch1");
      expect(channel.memberAgentIds).toEqual(["ag1"]);
      expect(channel.revision).toBe(3);
      expect((await store.getChannelTask("ct2")).parentTaskId).toBe("ct1");
      expect((await store.getChannelTask("ct1")).state).toBe("queued");

      expect(await importOpenBot(source, target.db)).toEqual({
        agents: 0,
        agentTasks: 0,
        channels: 0,
        channelTasks: 0,
        channelMessages: 0,
      });
      source.close();
    });
  });
}
