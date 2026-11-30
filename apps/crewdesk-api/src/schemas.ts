// Request validation. Every body is a strict object: an unknown key is an error, not ignored, so a
// typo in a client never silently drops a field.

import { z } from "zod";

// The provider ids the desktop app knows (`AGENT_PROVIDERS` in @openbot/contracts), plus any custom
// ACP provider id that follows the same pattern.
const PROVIDER_ID = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u, "a lowercase provider id such as codex");

const name = z.string().trim().min(1).max(80);
const shortText = z.string().max(200);
const longText = z.string().max(100_000);
const id = z.string().min(1).max(200);

export const AgentCreate = z.strictObject({
  id: id.optional(),
  name,
  title: shortText.default(""),
  description: z.string().max(2_000).default(""),
  provider: PROVIDER_ID,
  model: z.string().trim().min(1).max(200),
  reasoningEffort: z.string().max(40).nullable().default(null),
  instructions: longText.default(""),
  workspacePath: z.string().max(4_096).default(""),
});
export type AgentCreate = z.output<typeof AgentCreate>;

export const AgentUpdate = z
  .strictObject({
    name: name.optional(),
    title: shortText.optional(),
    description: z.string().max(2_000).optional(),
    provider: PROVIDER_ID.optional(),
    model: z.string().trim().min(1).max(200).optional(),
    reasoningEffort: z.string().max(40).nullable().optional(),
    instructions: longText.optional(),
    workspacePath: z.string().max(4_096).optional(),
    archived: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "send at least one field");
export type AgentUpdate = z.output<typeof AgentUpdate>;

export const TASK_OUTCOMES = ["completed", "failed", "interrupted"] as const;

export const AgentTaskCreate = z.strictObject({
  title: z.string().trim().min(1).max(200),
  origin: z.enum(["user", "agent"]).default("user"),
});
export type AgentTaskCreate = z.output<typeof AgentTaskCreate>;

export const AgentTaskUpdate = z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    outcome: z.enum(TASK_OUTCOMES).nullable().optional(),
    error: z.string().max(4_000).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "send at least one field");
export type AgentTaskUpdate = z.output<typeof AgentTaskUpdate>;

export const MESSAGE_STATUSES = ["queued", "delivered", "completed", "failed", "cancelled"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const MessageSend = z
  .strictObject({
    recipientAgentIds: z.array(id).min(1).max(50),
    senderKind: z.enum(["user", "agent", "system"]).default("user"),
    senderAgentId: id.nullable().default(null),
    taskId: id.nullable().default(null),
    replyToMessageId: id.nullable().default(null),
    text: z.string().min(1).max(100_000),
  })
  .refine((value) => (value.senderKind === "agent") === (value.senderAgentId !== null), {
    message: "senderAgentId is required when senderKind is agent, and only then",
    path: ["senderAgentId"],
  });
export type MessageSend = z.output<typeof MessageSend>;

export const MessageStatusUpdate = z.strictObject({
  status: z.enum(["delivered", "completed", "failed", "cancelled"]),
  error: z.string().max(4_000).nullable().default(null),
});
export type MessageStatusUpdate = z.output<typeof MessageStatusUpdate>;

export const ChannelCreate = z.strictObject({
  id: id.optional(),
  name,
  title: shortText.default(""),
  instructions: longText.default(""),
  memberAgentIds: z.array(id).max(100).default([]),
  leadAgentId: id.nullable().default(null),
});
export type ChannelCreate = z.output<typeof ChannelCreate>;

export const ChannelUpdate = z
  .strictObject({
    name: name.optional(),
    title: shortText.optional(),
    instructions: longText.optional(),
    memberAgentIds: z.array(id).max(100).optional(),
    leadAgentId: id.nullable().optional(),
    archived: z.boolean().optional(),
    /** Optimistic concurrency: when sent, the update applies only to this revision. */
    revision: z.number().int().positive().optional(),
  })
  .refine((value) => Object.keys(value).some((key) => key !== "revision"), "send at least one field");
export type ChannelUpdate = z.output<typeof ChannelUpdate>;

export const ChannelMessageCreate = z.strictObject({
  authorKind: z.enum(["member", "agent", "coordinator"]).default("member"),
  authorId: id,
  authorName: z.string().trim().min(1).max(80),
  taskId: id.nullable().default(null),
  text: z.string().min(1).max(100_000),
});
export type ChannelMessageCreate = z.output<typeof ChannelMessageCreate>;

export const CHANNEL_TASK_STATES = [
  "queued",
  "running",
  "waiting",
  "paused",
  "completed",
  "failed",
  "cancelled",
] as const;

export const ChannelTaskCreate = z.strictObject({
  instruction: z.string().trim().min(1).max(20_000),
  expectedResult: z.string().max(4_000).default(""),
  ownerAgentId: id.nullable().default(null),
  parentTaskId: id.nullable().default(null),
});
export type ChannelTaskCreate = z.output<typeof ChannelTaskCreate>;

export const ChannelTaskUpdate = z
  .strictObject({
    state: z.enum(CHANNEL_TASK_STATES).optional(),
    ownerAgentId: id.nullable().optional(),
    instruction: z.string().trim().min(1).max(20_000).optional(),
    expectedResult: z.string().max(4_000).optional(),
    error: z.string().max(4_000).nullable().optional(),
    revision: z.number().int().positive().optional(),
  })
  .refine((value) => Object.keys(value).some((key) => key !== "revision"), "send at least one field");
export type ChannelTaskUpdate = z.output<typeof ChannelTaskUpdate>;

const ATTACHMENT_OWNER_KINDS = ["agent", "channel", "message", "channel_message", "task"] as const;

export const AttachmentCreate = z.strictObject({
  ownerKind: z.enum(ATTACHMENT_OWNER_KINDS),
  ownerId: id,
  name: z.string().trim().min(1).max(255),
  path: z.string().min(1).max(4_096),
  mimeType: z.string().max(255).nullable().default(null),
  sizeBytes: z.number().int().nonnegative().nullable().default(null),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u, "a lowercase hex SHA-256")
    .nullable()
    .default(null),
});
export type AttachmentCreate = z.output<typeof AttachmentCreate>;

export const PageQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(200).optional(),
});
export type PageQuery = z.output<typeof PageQuery>;

export const AgentListQuery = PageQuery.extend({
  archived: z.enum(["true", "false", "all"]).default("false"),
  provider: PROVIDER_ID.optional(),
});
export type AgentListQuery = z.output<typeof AgentListQuery>;

export const ChannelListQuery = PageQuery.extend({
  archived: z.enum(["true", "false", "all"]).default("false"),
});
export type ChannelListQuery = z.output<typeof ChannelListQuery>;

export const TaskListQuery = PageQuery.extend({
  open: z.enum(["true", "false", "all"]).default("all"),
});
export type TaskListQuery = z.output<typeof TaskListQuery>;

export const MessageListQuery = PageQuery.extend({
  status: z.enum(MESSAGE_STATUSES).optional(),
});
export type MessageListQuery = z.output<typeof MessageListQuery>;

export const ChannelMessageListQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  afterSequence: z.coerce.number().int().nonnegative().default(0),
});
export type ChannelMessageListQuery = z.output<typeof ChannelMessageListQuery>;

export const ChannelTaskListQuery = PageQuery.extend({
  state: z.enum(CHANNEL_TASK_STATES).optional(),
});
export type ChannelTaskListQuery = z.output<typeof ChannelTaskListQuery>;

export const AttachmentListQuery = PageQuery.extend({
  ownerKind: z.enum(ATTACHMENT_OWNER_KINDS).optional(),
  ownerId: id.optional(),
});
export type AttachmentListQuery = z.output<typeof AttachmentListQuery>;
