// The repository: every read and write of the API's data, written once against the Db adapter so
// SQLite and PostgreSQL behave the same. Ids are UUIDv7, which sort by creation time, so `ORDER BY
// id` is creation order and a page cursor is simply the last id of the previous page.

import { randomUUIDv7 } from "bun";
import { constraintKind, type Db, type Row, type SqlValue } from "./db";
import { conflict, notFound } from "./errors";
import {
  type AgentCreate,
  type AgentListQuery,
  type AgentTaskCreate,
  type AgentTaskUpdate,
  type AgentUpdate,
  type AttachmentCreate,
  type AttachmentListQuery,
  CHANNEL_TASK_STATES,
  type ChannelCreate,
  type ChannelListQuery,
  type ChannelMessageCreate,
  type ChannelMessageListQuery,
  type ChannelTaskCreate,
  type ChannelTaskListQuery,
  type ChannelTaskUpdate,
  type ChannelUpdate,
  MESSAGE_STATUSES,
  type MessageListQuery,
  type MessageSend,
  type MessageStatus,
  type MessageStatusUpdate,
  type PageQuery,
  TASK_OUTCOMES,
  type TaskListQuery,
} from "./schemas";

export interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

export interface Agent {
  id: string;
  name: string;
  title: string;
  description: string;
  provider: string;
  model: string;
  reasoningEffort: string | null;
  instructions: string;
  workspacePath: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AgentTask {
  id: string;
  agentId: string;
  origin: "user" | "agent";
  title: string;
  outcome: "completed" | "failed" | "interrupted" | null;
  error: string | null;
  closed: boolean;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface Message {
  id: string;
  recipientAgentId: string;
  senderKind: "user" | "agent" | "system";
  senderAgentId: string | null;
  taskId: string | null;
  replyToMessageId: string | null;
  text: string;
  status: MessageStatus;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface QueueState {
  agentId: string;
  paused: boolean;
  queued: number;
  updatedAt: string | null;
}

export interface Channel {
  id: string;
  name: string;
  title: string;
  instructions: string;
  memberAgentIds: string[];
  leadAgentId: string | null;
  archived: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelMessage {
  id: string;
  channelId: string;
  sequence: number;
  author: { kind: "member" | "agent" | "coordinator"; id: string; name: string };
  taskId: string | null;
  text: string;
  createdAt: string;
}

export interface ChannelTask {
  id: string;
  channelId: string;
  parentTaskId: string | null;
  ownerAgentId: string | null;
  instruction: string;
  expectedResult: string;
  state: "queued" | "running" | "waiting" | "paused" | "completed" | "failed" | "cancelled";
  error: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface Attachment {
  id: string;
  ownerKind: string;
  ownerId: string;
  name: string;
  path: string;
  mimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  createdAt: string;
}

// --- row mapping ------------------------------------------------------------------------------

function text(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== "string") throw new Error(`column ${column} is not text`);
  return value;
}

/** Reads a text column that must be one of `values` (the CHECK rule of the column). */
function oneOf<const T extends readonly string[]>(row: Row, column: string, values: T): T[number] {
  const value = row[column];
  const match = values.find((candidate) => candidate === value);
  if (match === undefined) throw new Error(`column ${column} has an unexpected value`);
  return match;
}

function nullableOneOf<const T extends readonly string[]>(row: Row, column: string, values: T): T[number] | null {
  return row[column] === null || row[column] === undefined ? null : oneOf(row, column, values);
}

function nullableText(row: Row, column: string): string | null {
  const value = row[column];
  return value === null || value === undefined ? null : String(value);
}

function timestamp(row: Row, column: string): string {
  const value = row[column];
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return new Date(value).toISOString();
  throw new Error(`column ${column} is not a timestamp`);
}

function nullableTimestamp(row: Row, column: string): string | null {
  return row[column] === null || row[column] === undefined ? null : timestamp(row, column);
}

function flag(row: Row, column: string): boolean {
  const value = row[column];
  return value === true || value === 1 || value === "1" || value === "t";
}

function count(row: Row, column: string): number {
  return Number(row[column] ?? 0);
}

function nullableCount(row: Row, column: string): number | null {
  return row[column] === null || row[column] === undefined ? null : Number(row[column]);
}

function toAgent(row: Row): Agent {
  return {
    id: text(row, "id"),
    name: text(row, "name"),
    title: text(row, "title"),
    description: text(row, "description"),
    provider: text(row, "provider"),
    model: text(row, "model"),
    reasoningEffort: nullableText(row, "reasoning_effort"),
    instructions: text(row, "instructions"),
    workspacePath: text(row, "workspace_path"),
    archived: flag(row, "archived"),
    createdAt: timestamp(row, "created_at"),
    updatedAt: timestamp(row, "updated_at"),
  };
}

function toAgentTask(row: Row): AgentTask {
  const closedAt = nullableTimestamp(row, "closed_at");
  return {
    id: text(row, "id"),
    agentId: text(row, "agent_id"),
    origin: oneOf(row, "origin", ["user", "agent"]),
    title: text(row, "title"),
    outcome: nullableOneOf(row, "outcome", TASK_OUTCOMES),
    error: nullableText(row, "error"),
    closed: closedAt !== null,
    createdAt: timestamp(row, "created_at"),
    updatedAt: timestamp(row, "updated_at"),
    closedAt,
  };
}

function toMessage(row: Row): Message {
  return {
    id: text(row, "id"),
    recipientAgentId: text(row, "recipient_agent_id"),
    senderKind: oneOf(row, "sender_kind", ["user", "agent", "system"]),
    senderAgentId: nullableText(row, "sender_agent_id"),
    taskId: nullableText(row, "task_id"),
    replyToMessageId: nullableText(row, "reply_to_message_id"),
    text: text(row, "text"),
    status: oneOf(row, "status", MESSAGE_STATUSES),
    error: nullableText(row, "error"),
    createdAt: timestamp(row, "created_at"),
    updatedAt: timestamp(row, "updated_at"),
  };
}

function toChannelMessage(row: Row): ChannelMessage {
  return {
    id: text(row, "id"),
    channelId: text(row, "channel_id"),
    sequence: count(row, "sequence"),
    author: {
      kind: oneOf(row, "author_kind", ["member", "agent", "coordinator"]),
      id: text(row, "author_id"),
      name: text(row, "author_name"),
    },
    taskId: nullableText(row, "task_id"),
    text: text(row, "text"),
    createdAt: timestamp(row, "created_at"),
  };
}

function toChannelTask(row: Row): ChannelTask {
  return {
    id: text(row, "id"),
    channelId: text(row, "channel_id"),
    parentTaskId: nullableText(row, "parent_task_id"),
    ownerAgentId: nullableText(row, "owner_agent_id"),
    instruction: text(row, "instruction"),
    expectedResult: text(row, "expected_result"),
    state: oneOf(row, "state", CHANNEL_TASK_STATES),
    error: nullableText(row, "error"),
    revision: count(row, "revision"),
    createdAt: timestamp(row, "created_at"),
    updatedAt: timestamp(row, "updated_at"),
  };
}

function toAttachment(row: Row): Attachment {
  return {
    id: text(row, "id"),
    ownerKind: text(row, "owner_kind"),
    ownerId: text(row, "owner_id"),
    name: text(row, "name"),
    path: text(row, "path"),
    mimeType: nullableText(row, "mime_type"),
    sizeBytes: nullableCount(row, "size_bytes"),
    sha256: nullableText(row, "sha256"),
    createdAt: timestamp(row, "created_at"),
  };
}

// --- query helpers ----------------------------------------------------------------------------

/** Collects WHERE conditions with numbered parameters. */
class Where {
  readonly params: SqlValue[] = [];
  readonly #conditions: string[] = [];

  add(condition: string, ...values: SqlValue[]): this {
    let sql = condition;
    for (const value of values) {
      this.params.push(value);
      sql = sql.replace("?", `$${this.params.length}`);
    }
    this.#conditions.push(sql);
    return this;
  }

  param(value: SqlValue): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  toString(): string {
    return this.#conditions.length === 0 ? "" : `WHERE ${this.#conditions.join(" AND ")}`;
  }
}

async function page<T extends { id: string }>(
  db: Db,
  table: string,
  where: Where,
  query: PageQuery,
  map: (row: Row) => T,
): Promise<Page<T>> {
  if (query.cursor !== undefined) where.add("id > ?", query.cursor);
  const limit = where.param(query.limit + 1);
  const rows = await db.all(`SELECT * FROM ${table} ${where} ORDER BY id LIMIT ${limit}`, where.params);
  const data = rows.slice(0, query.limit).map(map);
  const last = data.at(-1);
  return { data, nextCursor: rows.length > query.limit && last ? last.id : null };
}

function archivedFilter(where: Where, archived: "true" | "false" | "all"): void {
  if (archived !== "all") where.add("archived = ?", archived === "true");
}

/** Builds `SET a = $1, b = $2` from the defined keys of a patch. */
type Patch = { readonly [key: string]: SqlValue | readonly string[] | undefined };

function setClause(where: Where, columns: { [key: string]: string }, patch: Patch): string[] {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const column = columns[key];
    // Arrays (channel members) are not columns; their owner writes them to their own table.
    if (column === undefined || value === undefined || (typeof value === "object" && value !== null)) continue;
    parts.push(`${column} = ${where.param(value)}`);
  }
  return parts;
}

function now(): string {
  return new Date().toISOString();
}

/** Turns a constraint error into a 409 with a readable message. Other errors pass through. */
function rethrowConstraint(error: unknown, uniqueMessage: string, foreignKeyMessage: string): never {
  const kind = constraintKind(error);
  if (kind === "unique") throw conflict(uniqueMessage);
  if (kind === "foreign_key") throw conflict(foreignKeyMessage);
  throw error;
}

// --- the store --------------------------------------------------------------------------------

export class Store {
  readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  // Agents -------------------------------------------------------------------------------------

  async listAgents(query: AgentListQuery): Promise<Page<Agent>> {
    const where = new Where();
    archivedFilter(where, query.archived);
    if (query.provider) where.add("provider = ?", query.provider);
    return page(this.db, "agents", where, query, toAgent);
  }

  async getAgent(id: string, db: Db = this.db): Promise<Agent> {
    const rows = await db.all("SELECT * FROM agents WHERE id = $1", [id]);
    const row = rows[0];
    if (!row) throw notFound("agent", id);
    return toAgent(row);
  }

  async createAgent(input: AgentCreate): Promise<Agent> {
    const id = input.id ?? randomUUIDv7();
    const at = now();
    try {
      await this.db.run(
        `INSERT INTO agents (id, name, title, description, provider, model, reasoning_effort, instructions,
           workspace_path, archived, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
        [
          id,
          input.name,
          input.title,
          input.description,
          input.provider,
          input.model,
          input.reasoningEffort,
          input.instructions,
          input.workspacePath,
          false,
          at,
        ],
      );
    } catch (error) {
      rethrowConstraint(error, `an agent with the id ${id} or the name ${input.name} exists`, "invalid reference");
    }
    return this.getAgent(id);
  }

  async updateAgent(id: string, patch: AgentUpdate): Promise<Agent> {
    const where = new Where();
    const sets = setClause(
      where,
      {
        name: "name",
        title: "title",
        description: "description",
        provider: "provider",
        model: "model",
        reasoningEffort: "reasoning_effort",
        instructions: "instructions",
        workspacePath: "workspace_path",
        archived: "archived",
      },
      patch,
    );
    sets.push(`updated_at = ${where.param(now())}`);
    try {
      const changed = await this.db.run(
        `UPDATE agents SET ${sets.join(", ")} WHERE id = ${where.param(id)}`,
        where.params,
      );
      if (changed === 0) throw notFound("agent", id);
    } catch (error) {
      rethrowConstraint(error, `an agent named ${patch.name} exists`, "invalid reference");
    }
    return this.getAgent(id);
  }

  async deleteAgent(id: string): Promise<void> {
    const changed = await this.db.run("DELETE FROM agents WHERE id = $1", [id]);
    if (changed === 0) throw notFound("agent", id);
  }

  // Agent tasks --------------------------------------------------------------------------------

  async listAgentTasks(agentId: string, query: TaskListQuery): Promise<Page<AgentTask>> {
    await this.getAgent(agentId);
    const where = new Where().add("agent_id = ?", agentId);
    if (query.open === "true") where.add("closed_at IS NULL");
    if (query.open === "false") where.add("closed_at IS NOT NULL");
    return page(this.db, "agent_tasks", where, query, toAgentTask);
  }

  async getAgentTask(id: string, db: Db = this.db): Promise<AgentTask> {
    const row = (await db.all("SELECT * FROM agent_tasks WHERE id = $1", [id]))[0];
    if (!row) throw notFound("task", id);
    return toAgentTask(row);
  }

  async createAgentTask(agentId: string, input: AgentTaskCreate): Promise<AgentTask> {
    await this.getAgent(agentId);
    const id = randomUUIDv7();
    const at = now();
    await this.db.run(
      `INSERT INTO agent_tasks (id, agent_id, origin, title, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)`,
      [id, agentId, input.origin, input.title, at],
    );
    return this.getAgentTask(id);
  }

  async updateAgentTask(id: string, patch: AgentTaskUpdate): Promise<AgentTask> {
    const task = await this.getAgentTask(id);
    if (task.closed) throw conflict(`task ${id} is closed`);
    const where = new Where();
    const sets = setClause(where, { title: "title", outcome: "outcome", error: "error" }, patch);
    sets.push(`updated_at = ${where.param(now())}`);
    await this.db.run(`UPDATE agent_tasks SET ${sets.join(", ")} WHERE id = ${where.param(id)}`, where.params);
    return this.getAgentTask(id);
  }

  async closeAgentTask(id: string): Promise<AgentTask> {
    const at = now();
    const changed = await this.db.run(
      "UPDATE agent_tasks SET closed_at = $1, updated_at = $1 WHERE id = $2 AND closed_at IS NULL",
      [at, id],
    );
    const task = await this.getAgentTask(id);
    if (changed === 0) throw conflict(`task ${id} is already closed`);
    return task;
  }

  async deleteAgentTask(id: string): Promise<void> {
    const changed = await this.db.run("DELETE FROM agent_tasks WHERE id = $1", [id]);
    if (changed === 0) throw notFound("task", id);
  }

  // Messages and queues ------------------------------------------------------------------------

  /** Queues one message per recipient, in one transaction: all of them or none. */
  async sendMessage(input: MessageSend): Promise<Message[]> {
    const recipients = [...new Set(input.recipientAgentIds)];
    return this.db.transaction(async (tx) => {
      if (input.senderAgentId !== null) await this.getAgent(input.senderAgentId, tx);
      if (input.taskId !== null) {
        const task = await this.getAgentTask(input.taskId, tx);
        if (task.closed) throw conflict(`task ${task.id} is closed and takes no more messages`);
      }
      if (input.replyToMessageId !== null) await this.getMessage(input.replyToMessageId, tx);
      const ids: string[] = [];
      for (const recipient of recipients) {
        await this.getAgent(recipient, tx);
        const id = randomUUIDv7();
        const at = now();
        await tx.run(
          `INSERT INTO messages (id, recipient_agent_id, sender_kind, sender_agent_id, task_id, reply_to_message_id,
             text, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $8)`,
          [id, recipient, input.senderKind, input.senderAgentId, input.taskId, input.replyToMessageId, input.text, at],
        );
        ids.push(id);
      }
      return Promise.all(ids.map((id) => this.getMessage(id, tx)));
    });
  }

  async getMessage(id: string, db: Db = this.db): Promise<Message> {
    const row = (await db.all("SELECT * FROM messages WHERE id = $1", [id]))[0];
    if (!row) throw notFound("message", id);
    return toMessage(row);
  }

  async listAgentMessages(agentId: string, query: MessageListQuery): Promise<Page<Message>> {
    await this.getAgent(agentId);
    const where = new Where().add("recipient_agent_id = ?", agentId);
    if (query.status) where.add("status = ?", query.status);
    return page(this.db, "messages", where, query, toMessage);
  }

  async updateMessageStatus(id: string, input: MessageStatusUpdate): Promise<Message> {
    const message = await this.getMessage(id);
    const allowed: { [from in MessageStatus]: readonly MessageStatus[] } = {
      queued: ["delivered", "cancelled", "failed"],
      delivered: ["completed", "failed", "cancelled"],
      completed: [],
      failed: [],
      cancelled: [],
    };
    if (!allowed[message.status].includes(input.status)) {
      throw conflict(`message ${id} is ${message.status} and cannot become ${input.status}`);
    }
    const changed = await this.db.run(
      "UPDATE messages SET status = $1, error = $2, updated_at = $3 WHERE id = $4 AND status = $5",
      [input.status, input.error, now(), id, message.status],
    );
    if (changed === 0) throw conflict(`message ${id} changed while it was updated; read it again`);
    return this.getMessage(id);
  }

  async queueState(agentId: string): Promise<QueueState> {
    await this.getAgent(agentId);
    const state = (await this.db.all("SELECT * FROM agent_queues WHERE agent_id = $1", [agentId]))[0];
    const queued = (
      await this.db.all("SELECT COUNT(*) AS queued FROM messages WHERE recipient_agent_id = $1 AND status = 'queued'", [
        agentId,
      ])
    )[0];
    return {
      agentId,
      paused: state ? flag(state, "paused") : false,
      queued: queued ? count(queued, "queued") : 0,
      updatedAt: state ? timestamp(state, "updated_at") : null,
    };
  }

  async setQueuePaused(agentId: string, paused: boolean): Promise<QueueState> {
    await this.getAgent(agentId);
    await this.db.run(
      `INSERT INTO agent_queues (agent_id, paused, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (agent_id) DO UPDATE SET paused = excluded.paused, updated_at = excluded.updated_at`,
      [agentId, paused, now()],
    );
    return this.queueState(agentId);
  }

  /**
   * Takes the oldest queued message of the agent and marks it delivered (FIFO). Returns null when
   * the queue is empty or paused. Two workers that claim at once never get the same message.
   */
  async claimNextMessage(agentId: string): Promise<Message | null> {
    const state = await this.queueState(agentId);
    if (state.paused) return null;
    const skipLocked = this.db.dialect === "postgres" ? "FOR UPDATE SKIP LOCKED" : "";
    const rows = await this.db.all(
      `UPDATE messages SET status = 'delivered', updated_at = $1
       WHERE id = (
         SELECT id FROM messages WHERE recipient_agent_id = $2 AND status = 'queued' ORDER BY id LIMIT 1 ${skipLocked}
       ) AND status = 'queued'
       RETURNING *`,
      [now(), agentId],
    );
    const row = rows[0];
    return row ? toMessage(row) : null;
  }

  // Channels -----------------------------------------------------------------------------------

  async #checkAgents(db: Db, ids: readonly string[]): Promise<void> {
    for (const id of ids) await this.getAgent(id, db);
  }

  async #channelMembers(db: Db, channelId: string): Promise<string[]> {
    const rows = await db.all("SELECT agent_id FROM channel_members WHERE channel_id = $1 ORDER BY position", [
      channelId,
    ]);
    return rows.map((row) => text(row, "agent_id"));
  }

  async #toChannel(db: Db, row: Row): Promise<Channel> {
    const id = text(row, "id");
    return {
      id,
      name: text(row, "name"),
      title: text(row, "title"),
      instructions: text(row, "instructions"),
      memberAgentIds: await this.#channelMembers(db, id),
      leadAgentId: nullableText(row, "lead_agent_id"),
      archived: flag(row, "archived"),
      revision: count(row, "revision"),
      createdAt: timestamp(row, "created_at"),
      updatedAt: timestamp(row, "updated_at"),
    };
  }

  async #replaceMembers(db: Db, channelId: string, members: readonly string[]): Promise<void> {
    await db.run("DELETE FROM channel_members WHERE channel_id = $1", [channelId]);
    let position = 0;
    for (const agentId of new Set(members)) {
      await db.run("INSERT INTO channel_members (channel_id, agent_id, position) VALUES ($1, $2, $3)", [
        channelId,
        agentId,
        position++,
      ]);
    }
  }

  async listChannels(query: ChannelListQuery): Promise<Page<Channel>> {
    const where = new Where();
    archivedFilter(where, query.archived);
    const result = await page(this.db, "channels", where, query, (row) => ({ id: text(row, "id"), row }));
    return {
      data: await Promise.all(result.data.map((entry) => this.#toChannel(this.db, entry.row))),
      nextCursor: result.nextCursor,
    };
  }

  async getChannel(id: string, db: Db = this.db): Promise<Channel> {
    const row = (await db.all("SELECT * FROM channels WHERE id = $1", [id]))[0];
    if (!row) throw notFound("channel", id);
    return this.#toChannel(db, row);
  }

  async createChannel(input: ChannelCreate): Promise<Channel> {
    const id = input.id ?? randomUUIDv7();
    const members =
      input.leadAgentId && !input.memberAgentIds.includes(input.leadAgentId)
        ? [input.leadAgentId, ...input.memberAgentIds]
        : input.memberAgentIds;
    try {
      return await this.db.transaction(async (tx) => {
        await this.#checkAgents(tx, members);
        const at = now();
        await tx.run(
          `INSERT INTO channels (id, name, title, instructions, lead_agent_id, archived, revision, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $7)`,
          [id, input.name, input.title, input.instructions, input.leadAgentId, false, at],
        );
        await this.#replaceMembers(tx, id, members);
        return this.getChannel(id, tx);
      });
    } catch (error) {
      rethrowConstraint(error, `a channel with the id ${id} or the name ${input.name} exists`, "invalid reference");
    }
  }

  async updateChannel(id: string, patch: ChannelUpdate): Promise<Channel> {
    try {
      return await this.db.transaction(async (tx) => {
        const channel = await this.getChannel(id, tx);
        if (patch.revision !== undefined && patch.revision !== channel.revision) {
          throw conflict(`channel ${id} is at revision ${channel.revision}, not ${patch.revision}`);
        }
        const lead = patch.leadAgentId === undefined ? channel.leadAgentId : patch.leadAgentId;
        let members = patch.memberAgentIds ?? channel.memberAgentIds;
        if (lead !== null && !members.includes(lead)) members = [lead, ...members];
        await this.#checkAgents(tx, members);
        const where = new Where();
        const sets = setClause(
          where,
          {
            name: "name",
            title: "title",
            instructions: "instructions",
            leadAgentId: "lead_agent_id",
            archived: "archived",
          },
          patch,
        );
        sets.push(`revision = revision + 1`, `updated_at = ${where.param(now())}`);
        await tx.run(`UPDATE channels SET ${sets.join(", ")} WHERE id = ${where.param(id)}`, where.params);
        await this.#replaceMembers(tx, id, members);
        return this.getChannel(id, tx);
      });
    } catch (error) {
      rethrowConstraint(error, `a channel named ${patch.name} exists`, "invalid reference");
    }
  }

  async deleteChannel(id: string): Promise<void> {
    const changed = await this.db.run("DELETE FROM channels WHERE id = $1", [id]);
    if (changed === 0) throw notFound("channel", id);
  }

  // Channel messages ---------------------------------------------------------------------------

  async listChannelMessages(channelId: string, query: ChannelMessageListQuery): Promise<Page<ChannelMessage>> {
    await this.getChannel(channelId);
    const rows = await this.db.all(
      "SELECT * FROM channel_messages WHERE channel_id = $1 AND sequence > $2 ORDER BY sequence LIMIT $3",
      [channelId, query.afterSequence, query.limit + 1],
    );
    const data = rows.slice(0, query.limit).map(toChannelMessage);
    const last = data.at(-1);
    return { data, nextCursor: rows.length > query.limit && last ? String(last.sequence) : null };
  }

  /** Appends a message with the next sequence of its channel. */
  async postChannelMessage(channelId: string, input: ChannelMessageCreate): Promise<ChannelMessage> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.transaction(async (tx) => {
          const channel = await this.getChannel(channelId, tx);
          if (channel.archived) throw conflict(`channel ${channelId} is archived`);
          if (input.taskId !== null) await this.#channelTaskIn(tx, channelId, input.taskId);
          const next = (
            await tx.all("SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM channel_messages WHERE channel_id = $1", [
              channelId,
            ])
          )[0];
          const id = randomUUIDv7();
          await tx.run(
            `INSERT INTO channel_messages (id, channel_id, sequence, author_kind, author_id, author_name, task_id, text, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              id,
              channelId,
              next ? count(next, "next") : 1,
              input.authorKind,
              input.authorId,
              input.authorName,
              input.taskId,
              input.text,
              now(),
            ],
          );
          const row = (await tx.all("SELECT * FROM channel_messages WHERE id = $1", [id]))[0];
          if (!row) throw new Error("the new channel message is missing");
          return toChannelMessage(row);
        });
      } catch (error) {
        // Two posts at once can pick the same sequence; the unique index stops the second. Retry it.
        if (constraintKind(error) === "unique" && attempt < 5) continue;
        throw error;
      }
    }
  }

  // Channel tasks ------------------------------------------------------------------------------

  async #channelTaskIn(db: Db, channelId: string, taskId: string): Promise<ChannelTask> {
    const task = await this.getChannelTask(taskId, db);
    if (task.channelId !== channelId) throw notFound("task", taskId);
    return task;
  }

  async listChannelTasks(channelId: string, query: ChannelTaskListQuery): Promise<Page<ChannelTask>> {
    await this.getChannel(channelId);
    const where = new Where().add("channel_id = ?", channelId);
    if (query.state) where.add("state = ?", query.state);
    return page(this.db, "channel_tasks", where, query, toChannelTask);
  }

  async getChannelTask(id: string, db: Db = this.db): Promise<ChannelTask> {
    const row = (await db.all("SELECT * FROM channel_tasks WHERE id = $1", [id]))[0];
    if (!row) throw notFound("task", id);
    return toChannelTask(row);
  }

  async createChannelTask(channelId: string, input: ChannelTaskCreate): Promise<ChannelTask> {
    return this.db.transaction(async (tx) => {
      const channel = await this.getChannel(channelId, tx);
      if (channel.archived) throw conflict(`channel ${channelId} is archived`);
      if (input.ownerAgentId !== null && !channel.memberAgentIds.includes(input.ownerAgentId)) {
        throw conflict(`agent ${input.ownerAgentId} is not a member of channel ${channelId}`);
      }
      if (input.parentTaskId !== null) await this.#channelTaskIn(tx, channelId, input.parentTaskId);
      const id = randomUUIDv7();
      const at = now();
      await tx.run(
        `INSERT INTO channel_tasks (id, channel_id, parent_task_id, owner_agent_id, instruction, expected_result, state,
           revision, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'queued', 1, $7, $7)`,
        [id, channelId, input.parentTaskId, input.ownerAgentId, input.instruction, input.expectedResult, at],
      );
      return this.getChannelTask(id, tx);
    });
  }

  async updateChannelTask(channelId: string, id: string, patch: ChannelTaskUpdate): Promise<ChannelTask> {
    return this.db.transaction(async (tx) => {
      const channel = await this.getChannel(channelId, tx);
      const task = await this.#channelTaskIn(tx, channelId, id);
      if (patch.revision !== undefined && patch.revision !== task.revision) {
        throw conflict(`task ${id} is at revision ${task.revision}, not ${patch.revision}`);
      }
      if (["completed", "failed", "cancelled"].includes(task.state) && patch.state !== undefined) {
        throw conflict(`task ${id} is ${task.state} and cannot change state`);
      }
      if (patch.ownerAgentId && !channel.memberAgentIds.includes(patch.ownerAgentId)) {
        throw conflict(`agent ${patch.ownerAgentId} is not a member of channel ${channelId}`);
      }
      const where = new Where();
      const sets = setClause(
        where,
        {
          state: "state",
          ownerAgentId: "owner_agent_id",
          instruction: "instruction",
          expectedResult: "expected_result",
          error: "error",
        },
        patch,
      );
      sets.push("revision = revision + 1", `updated_at = ${where.param(now())}`);
      const changed = await tx.run(
        `UPDATE channel_tasks SET ${sets.join(", ")} WHERE id = ${where.param(id)} AND revision = ${where.param(task.revision)}`,
        where.params,
      );
      if (changed === 0) throw conflict(`task ${id} changed while it was updated; read it again`);
      return this.getChannelTask(id, tx);
    });
  }

  // Attachments --------------------------------------------------------------------------------

  async #ownerExists(kind: string, id: string): Promise<void> {
    const tables: { [kind: string]: string } = {
      agent: "agents",
      channel: "channels",
      message: "messages",
      channel_message: "channel_messages",
      task: "agent_tasks",
    };
    const table = tables[kind];
    if (!table) throw notFound(kind, id);
    const found = await this.db.all(`SELECT id FROM ${table} WHERE id = $1`, [id]);
    if (found.length > 0) return;
    if (kind === "task" && (await this.db.all("SELECT id FROM channel_tasks WHERE id = $1", [id])).length > 0) return;
    throw notFound(kind.replace("_", " "), id);
  }

  async listAttachments(query: AttachmentListQuery): Promise<Page<Attachment>> {
    const where = new Where();
    if (query.ownerKind) where.add("owner_kind = ?", query.ownerKind);
    if (query.ownerId) where.add("owner_id = ?", query.ownerId);
    return page(this.db, "attachments", where, query, toAttachment);
  }

  async getAttachment(id: string): Promise<Attachment> {
    const row = (await this.db.all("SELECT * FROM attachments WHERE id = $1", [id]))[0];
    if (!row) throw notFound("attachment", id);
    return toAttachment(row);
  }

  async createAttachment(input: AttachmentCreate): Promise<Attachment> {
    await this.#ownerExists(input.ownerKind, input.ownerId);
    const id = randomUUIDv7();
    await this.db.run(
      `INSERT INTO attachments (id, owner_kind, owner_id, name, path, mime_type, size_bytes, sha256, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        id,
        input.ownerKind,
        input.ownerId,
        input.name,
        input.path,
        input.mimeType,
        input.sizeBytes,
        input.sha256,
        now(),
      ],
    );
    return this.getAttachment(id);
  }

  async deleteAttachment(id: string): Promise<void> {
    const changed = await this.db.run("DELETE FROM attachments WHERE id = $1", [id]);
    if (changed === 0) throw notFound("attachment", id);
  }

  // Stats --------------------------------------------------------------------------------------

  async stats(): Promise<{ [table: string]: number }> {
    const tables = [
      "agents",
      "agent_tasks",
      "messages",
      "channels",
      "channel_messages",
      "channel_tasks",
      "attachments",
    ];
    const result: { [table: string]: number } = {};
    for (const table of tables) {
      const row = (await this.db.all(`SELECT COUNT(*) AS n FROM ${table}`))[0];
      result[table] = row ? count(row, "n") : 0;
    }
    return result;
  }
}
