// `bun src/import-openbot.ts --source <path to openbot.db>`
//
// Copies the agents, agent tasks, channels, channel members, channel tasks and channel messages of
// an OpenBot desktop database into the crewdesk API's store (the one DATABASE_URL or SQLITE_PATH
// names). The desktop database is opened READ-ONLY and never changed: it stays the source of truth
// of the desktop app. Rows that already exist in the target (same id) are skipped, so the import
// can run again to pick up new rows.

import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";
import { loadConfig } from "./config";
import { type Db, openDatabase, type SqlValue } from "./db";
import { migrate } from "./migrations";

type Json = { [key: string]: unknown };
type SourceRow = { [column: string]: string | number | bigint | Uint8Array | null };

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rows(source: Database, sql: string): SourceRow[] {
  return source.query<SourceRow, []>(sql).all();
}

export interface ImportCounts {
  agents: number;
  agentTasks: number;
  channels: number;
  channelTasks: number;
  channelMessages: number;
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parse(raw: unknown): Json | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function hasTable(source: Database, name: string): boolean {
  return (
    source.query<SourceRow, [string]>("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
    null
  );
}

async function insert(target: Db, sql: string, params: readonly SqlValue[]): Promise<number> {
  return target.run(`${sql} ON CONFLICT DO NOTHING`, params);
}

const CHANNEL_TASK_STATES = new Set(["queued", "running", "waiting", "paused", "completed", "failed", "cancelled"]);

export async function importOpenBot(source: Database, target: Db): Promise<ImportCounts> {
  const counts: ImportCounts = { agents: 0, agentTasks: 0, channels: 0, channelTasks: 0, channelMessages: 0 };
  const now = new Date().toISOString();
  const agentIds = new Set<string>();

  await target.transaction(async (tx) => {
    if (hasTable(source, "projection_agents")) {
      for (const row of rows(source, "SELECT agent_id, model, updated_at, agent_json FROM projection_agents")) {
        const agent = parse(row.agent_json);
        const id = str(row.agent_id);
        if (!agent || !id) continue;
        agentIds.add(id);
        const updated = str(row.updated_at) || now;
        // Names are unique in this store; a short id suffix keeps two agents with one name apart.
        let name = str(agent.name, id) || id;
        const taken = await tx.all("SELECT id FROM agents WHERE name = $1 AND id <> $2", [name, id]);
        if (taken.length > 0) name = `${name} (${id.slice(0, 8)})`;
        counts.agents += await insert(
          tx,
          `INSERT INTO agents (id, name, title, description, provider, model, reasoning_effort, instructions,
             workspace_path, archived, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, '', $8, $9, $10, $10)`,
          [
            id,
            name,
            str(agent.title),
            str(agent.description),
            str(agent.provider, "codex"),
            str(row.model) || str(agent.model, "unknown"),
            strOrNull(agent.reasoningEffort),
            str(agent.workspacePath),
            typeof agent.hiddenAt === "string",
            updated,
          ],
        );
      }
    }

    if (hasTable(source, "projection_agent_tasks")) {
      for (const row of rows(source, "SELECT * FROM projection_agent_tasks")) {
        if (!agentIds.has(str(row.agent_id))) continue;
        counts.agentTasks += await insert(
          tx,
          `INSERT INTO agent_tasks (id, agent_id, origin, title, outcome, error, created_at, updated_at, closed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            str(row.task_id),
            str(row.agent_id),
            str(row.origin) === "agent" ? "agent" : "user",
            str(row.title, "Task"),
            strOrNull(row.outcome),
            strOrNull(row.error),
            str(row.created_at) || now,
            str(row.updated_at) || now,
            strOrNull(row.closed_at),
          ],
        );
      }
    }

    const channelIds = new Set<string>();
    if (hasTable(source, "projection_channels")) {
      for (const row of rows(source, "SELECT channel_id, channel_json FROM projection_channels")) {
        const channel = parse(row.channel_json);
        const id = str(row.channel_id);
        if (!channel || !id) continue;
        channelIds.add(id);
        const created = str(channel.createdAt) || now;
        const lead = strOrNull(channel.leadAgentId);
        let name = str(channel.name, id) || id;
        const taken = await tx.all("SELECT id FROM channels WHERE name = $1 AND id <> $2", [name, id]);
        if (taken.length > 0) name = `${name} (${id.slice(0, 8)})`;
        counts.channels += await insert(
          tx,
          `INSERT INTO channels (id, name, title, instructions, lead_agent_id, archived, revision, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
          [
            id,
            name,
            str(channel.title),
            str(channel.instructions),
            lead && agentIds.has(lead) ? lead : null,
            channel.archived === true,
            typeof channel.revision === "number" ? channel.revision : 1,
            created,
          ],
        );
        const members = Array.isArray(channel.members) ? channel.members : [];
        let position = 0;
        for (const member of members) {
          const agentId = isRecord(member) ? str(member.agentId) : "";
          if (!agentIds.has(agentId)) continue;
          await insert(tx, "INSERT INTO channel_members (channel_id, agent_id, position) VALUES ($1, $2, $3)", [
            id,
            agentId,
            position++,
          ]);
        }
      }
    }

    if (hasTable(source, "projection_channel_tasks")) {
      // Parents first, so a child's parent_task_id always points at a row that exists.
      const tasks = rows(source, "SELECT task_id, channel_id, task_json FROM projection_channel_tasks")
        .map((row) => ({ row, task: parse(row.task_json) }))
        .filter((entry) => entry.task && channelIds.has(str(entry.row.channel_id)));
      const ids = new Set(tasks.map((entry) => str(entry.row.task_id)));
      tasks.sort((a, b) => Number(a.task?.parentTaskId != null) - Number(b.task?.parentTaskId != null));
      for (const { row, task } of tasks) {
        if (!task) continue;
        const parent = strOrNull(task.parentTaskId);
        const owner = strOrNull(task.ownerAgentId);
        const state = str(task.state, "queued");
        counts.channelTasks += await insert(
          tx,
          `INSERT INTO channel_tasks (id, channel_id, parent_task_id, owner_agent_id, instruction, expected_result, state,
             error, revision, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
          [
            str(row.task_id),
            str(row.channel_id),
            parent && ids.has(parent) ? parent : null,
            owner && agentIds.has(owner) ? owner : null,
            str(task.instruction, "(no instruction)") || "(no instruction)",
            str(task.expectedResult),
            CHANNEL_TASK_STATES.has(state) ? state : "queued",
            strOrNull(task.error),
            typeof task.revision === "number" ? task.revision : 1,
            now,
          ],
        );
      }
    }

    if (hasTable(source, "projection_channel_messages")) {
      const taskIds = new Set((await tx.all("SELECT id FROM channel_tasks")).map((row) => String(row.id)));
      const sql =
        "SELECT channel_id, message_id, sequence, message_json FROM projection_channel_messages ORDER BY channel_id, sequence";
      for (const row of rows(source, sql)) {
        const entry = parse(row.message_json);
        if (!entry || !channelIds.has(str(row.channel_id))) continue;
        const author = isRecord(entry.author) ? entry.author : {};
        const message = isRecord(entry.message) ? entry.message : {};
        const kind = str(author.kind);
        const taskId = strOrNull(entry.taskId);
        counts.channelMessages += await insert(
          tx,
          `INSERT INTO channel_messages (id, channel_id, sequence, author_kind, author_id, author_name, task_id, text, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            str(row.message_id),
            str(row.channel_id),
            Number(row.sequence),
            kind === "agent" || kind === "coordinator" ? kind : "member",
            str(author.id, "unknown") || "unknown",
            str(author.name, "Unknown") || "Unknown",
            taskId && taskIds.has(taskId) ? taskId : null,
            str(message.text),
            str(message.createdAt) || now,
          ],
        );
      }
    }
  });
  return counts;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { source: { type: "string" } } });
  if (!values.source) {
    console.error("usage: bun src/import-openbot.ts --source <path to openbot.db>");
    process.exit(2);
  }
  const source = new Database(values.source, { readonly: true });
  const config = loadConfig();
  const target = openDatabase(config.databaseUrl, config.sqlitePath);
  try {
    await migrate(target);
    const counts = await importOpenBot(source, target);
    console.log(`[crewdesk] imported into ${target.dialect}:`, counts);
  } finally {
    source.close();
    await target.close();
  }
}
