# crewdesk API

crewdesk is a REST API for the OpenBot data model: agents (AI teammates), their tasks and FIFO
message queues, agent-to-agent messages, shared channels with messages and tasks, and file
(attachment) metadata. It stores data in **PostgreSQL** when `DATABASE_URL` is set, and in a local
**SQLite** file otherwise. The code is in [`apps/crewdesk-api`](../apps/crewdesk-api/README.md).

- OpenAPI 3.1 spec: [`apps/crewdesk-api/openapi.yaml`](../apps/crewdesk-api/openapi.yaml)
- A running server also serves the spec at `/openapi.yaml` and interactive docs at `/docs`.
- Image: `ghcr.io/donnie3237/crewdesk`

crewdesk runs as its own service with its own database. It does not write to the desktop app's
`openbot.db`, which stays the desktop app's source of truth; `import:openbot` copies from it
read-only (see [Import from the desktop app](#import-from-the-desktop-app)).

## Run it

### With Docker and PostgreSQL

```bash
export API_TOKEN=$(openssl rand -hex 24)
docker compose -f apps/crewdesk-api/docker-compose.yml up -d
curl http://127.0.0.1:8787/healthz
```

The compose file starts `crewdesk-db` (PostgreSQL 17) and `crewdesk-api`, and publishes the API on
`127.0.0.1:8787` only. Add `--build` to build the image from your checkout instead of pulling
`ghcr.io/donnie3237/crewdesk:latest`. Set `POSTGRES_PASSWORD` before you keep real data in it.

### With the image and your own PostgreSQL

```bash
docker run -d --name crewdesk -p 127.0.0.1:8787:8787 \
  -e DATABASE_URL=postgres://user:password@db-host:5432/crewdesk \
  -e API_TOKEN=change-me-to-a-long-random-token \
  ghcr.io/donnie3237/crewdesk:latest
```

Without `DATABASE_URL` the container keeps a SQLite file in the `/data` volume.

### From source (Bun)

```bash
bun install
bun run crewdesk:start                     # SQLite in apps/crewdesk-api/data/crewdesk.db
DATABASE_URL=postgres://... bun run crewdesk:start
```

The server applies pending migrations when it starts. `bun run --cwd apps/crewdesk-api migrate`
applies them without starting the server.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | empty | `postgres://` or `postgresql://` URL. When set, PostgreSQL is the store. |
| `SQLITE_PATH` | `./data/crewdesk.db` (`/data/crewdesk.db` in the image) | SQLite file used when `DATABASE_URL` is empty. `:memory:` keeps nothing. |
| `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Listen address. |
| `PORT` | `8787` | Listen port. |
| `API_TOKEN` | empty | At least 16 characters. When set, every `/api/*` request needs `Authorization: Bearer <API_TOKEN>`. |
| `CORS_ORIGIN` | empty | Value of `Access-Control-Allow-Origin`. Empty sends no CORS headers. |
| `MAX_BODY_BYTES` | `1048576` | Largest accepted request body. |

The server warns at start when it listens on a non-loopback address without `API_TOKEN`. Always set
a token when anything other than your own computer can reach it. See
[`.env.example`](../apps/crewdesk-api/.env.example).

## Conventions

- Base path `/api/v1`. Bodies are JSON (`content-type: application/json`); unknown keys are rejected.
- Ids are UUIDv7 strings, so they sort by creation time. `POST /agents` and `POST /channels` accept
  your own `id`.
- Lists answer `{ "data": [...], "nextCursor": "..." | null }`. Pass `?cursor=<nextCursor>` for the
  next page and `?limit=1..200` (default 50). Channel messages page by `afterSequence` instead.
- Timestamps are ISO-8601 in UTC.
- `PATCH /channels/{id}` and `PATCH /channels/{id}/tasks/{taskId}` accept `revision`: the change
  applies only if the record is still at that revision, otherwise 409.

### Errors

Every error has one shape:

```json
{
  "error": {
    "code": "validation_failed",
    "message": "the request body is not valid",
    "details": [{ "path": "body.provider", "message": "a lowercase provider id such as codex" }]
  }
}
```

| Status | `code` | When |
| --- | --- | --- |
| 400 | `validation_failed`, `bad_request` | The body or query is invalid, or the body is not JSON. |
| 401 | `unauthorized` | `API_TOKEN` is set and the bearer token is missing or wrong. |
| 404 | `not_found` | The resource, or one it refers to, does not exist. |
| 405 | `method_not_allowed` | The path exists but not with this method. |
| 409 | `conflict` | A unique name, a revision, or a state rule stops the change. |
| 413 | `payload_too_large` | The body is larger than `MAX_BODY_BYTES`. |
| 415 | `unsupported_media_type` | The body is not `application/json`. |
| 500 | `internal` | An unexpected failure; details are only in the server log. |

## Endpoints

| Method | Path | Does |
| --- | --- | --- |
| GET | `/healthz` | Liveness and database check (no auth). 503 when the database does not answer. |
| GET | `/openapi.yaml`, `/docs` | The spec and the Redoc page (no auth). |
| GET | `/api/v1/stats` | Row counts per table. |
| GET, POST | `/api/v1/agents` | List (`archived=false\|true\|all`, `provider`) or create agents. |
| GET, PATCH, DELETE | `/api/v1/agents/{agentId}` | Read, change, or delete an agent (its tasks, messages and memberships go too). |
| GET, POST | `/api/v1/agents/{agentId}/tasks` | List (`open=all\|true\|false`) or start tasks of an agent. |
| GET, PATCH, DELETE | `/api/v1/tasks/{taskId}` | Read, change (`title`, `outcome`, `error`), or delete a task. |
| POST | `/api/v1/tasks/{taskId}/close` | Close a task; a closed task takes no more changes or messages. |
| POST | `/api/v1/messages` | Queue a message for one or more agents, all or nothing. |
| GET, PATCH | `/api/v1/messages/{messageId}` | Read a message or move its status. |
| GET | `/api/v1/agents/{agentId}/messages` | Messages sent to an agent (`status` filter). |
| GET | `/api/v1/agents/{agentId}/queue` | Queue state: `paused` and the number queued. |
| POST | `/api/v1/agents/{agentId}/queue/pause`, `/resume` | Pause or resume handing out messages. |
| POST | `/api/v1/agents/{agentId}/queue/claim` | Take the oldest queued message (200), or 204 when empty or paused. |
| GET, POST | `/api/v1/channels` | List (`archived`) or create channels. |
| GET, PATCH, DELETE | `/api/v1/channels/{channelId}` | Read, change (members, lead, archive, ...), or delete a channel. |
| GET, POST | `/api/v1/channels/{channelId}/messages` | Read in sequence order (`afterSequence`, `limit`) or post. |
| GET, POST | `/api/v1/channels/{channelId}/tasks` | List (`state`) or create channel tasks. |
| PATCH | `/api/v1/channels/{channelId}/tasks/{taskId}` | Change a channel task's state, owner or text. |
| GET, POST | `/api/v1/attachments` | List (`ownerKind`, `ownerId`) or record file metadata. |
| GET, DELETE | `/api/v1/attachments/{attachmentId}` | Read or delete file metadata. |

### Message status

`queued` → `delivered` → `completed`. `queued` can also become `cancelled` or `failed`, and
`delivered` can become `failed` or `cancelled`. `completed`, `failed` and `cancelled` are final.
`POST .../queue/claim` moves the oldest `queued` message to `delivered`; two workers that claim at
once never get the same message (PostgreSQL uses `FOR UPDATE SKIP LOCKED`).

### Channel task state

`queued`, `running`, `waiting`, `paused`, then one of the final states `completed`, `failed` or
`cancelled`. A task's owner must be a member of its channel.

## Examples

The examples set `T` to your token and `API` to the base URL:

```bash
API=http://127.0.0.1:8787/api/v1
T="Authorization: Bearer $API_TOKEN"
```

Create two agents:

```bash
curl -s -H "$T" -H 'content-type: application/json' \
  -d '{"name":"Ada","provider":"claude","model":"claude-opus-5","title":"Reviewer"}' $API/agents
```

```json
{
  "id": "01a22a76-5521-737f-ab42-9aaa8cde9593",
  "name": "Ada",
  "title": "Reviewer",
  "description": "",
  "provider": "claude",
  "model": "claude-opus-5",
  "reasoningEffort": null,
  "instructions": "",
  "workspacePath": "",
  "archived": false,
  "createdAt": "2026-11-30T03:18:47.841Z",
  "updatedAt": "2026-11-30T03:18:47.841Z"
}
```

Send a message from one agent to another, then let the recipient's worker take it:

```bash
curl -s -H "$T" -H 'content-type: application/json' \
  -d '{"recipientAgentIds":["<ADA_ID>"],"senderKind":"agent","senderAgentId":"<GROK_ID>","text":"Please review PR 42"}' \
  $API/messages
curl -s -X POST -H "$T" $API/agents/<ADA_ID>/queue/claim
curl -s -X PATCH -H "$T" -H 'content-type: application/json' -d '{"status":"completed"}' $API/messages/<MESSAGE_ID>
```

```json
{
  "data": [
    {
      "id": "01a22a76-6c10-7a2e-8f3b-5d2c1e0f9a77",
      "recipientAgentId": "<ADA_ID>",
      "senderKind": "agent",
      "senderAgentId": "<GROK_ID>",
      "taskId": null,
      "replyToMessageId": null,
      "text": "Please review PR 42",
      "status": "queued",
      "error": null,
      "createdAt": "2026-11-30T03:20:00.000Z",
      "updatedAt": "2026-11-30T03:20:00.000Z"
    }
  ]
}
```

Create a channel, post to it and delegate a task:

```bash
curl -s -H "$T" -H 'content-type: application/json' \
  -d '{"name":"launch","title":"Launch plan","memberAgentIds":["<ADA_ID>"],"leadAgentId":"<GROK_ID>"}' $API/channels
curl -s -H "$T" -H 'content-type: application/json' \
  -d '{"authorKind":"member","authorId":"me","authorName":"Me","text":"Kick-off at 10:00"}' $API/channels/<CHANNEL_ID>/messages
curl -s -H "$T" -H 'content-type: application/json' \
  -d '{"instruction":"Write the release notes","ownerAgentId":"<ADA_ID>"}' $API/channels/<CHANNEL_ID>/tasks
curl -s -X PATCH -H "$T" -H 'content-type: application/json' \
  -d '{"state":"running","revision":1}' $API/channels/<CHANNEL_ID>/tasks/<TASK_ID>
```

Page through every agent:

```bash
curl -s -H "$T" "$API/agents?limit=50"
curl -s -H "$T" "$API/agents?limit=50&cursor=<nextCursor>"
```

## Database

Tables: `agents`, `agent_queues`, `agent_tasks`, `messages`, `channels`, `channel_members`,
`channel_tasks`, `channel_messages`, `attachments`, and `schema_migrations`. Both stores have the
same tables and columns; PostgreSQL uses `TIMESTAMPTZ` and `BOOLEAN` where SQLite uses ISO-8601 text
and 0/1. Migrations live in `apps/crewdesk-api/src/migrations.ts`. Each runs once inside one
transaction with its marker row, and PostgreSQL takes an advisory lock so two servers that start
together do not race. Never edit a shipped migration: append the next version.

## Import from the desktop app

```bash
DATABASE_URL=postgres://... bun run --cwd apps/crewdesk-api import:openbot --source /path/to/openbot.db
```

The importer opens `openbot.db` read-only and copies agents, agent tasks, channels with their members,
channel tasks and channel messages into the crewdesk store. Rows that already exist (same id) are
skipped, so it can run again. Close the desktop app first if you want a consistent snapshot. Queued
mailbox deliveries, thread history and attachments are not imported.

## Tests

```bash
bun run test:crewdesk                                    # SQLite only
TEST_DATABASE_URL=postgres://user:pass@127.0.0.1:5432/postgres bun run test:crewdesk
```

With `TEST_DATABASE_URL`, every suite also runs against PostgreSQL in a new database that it creates
and drops, so the user in the URL needs `CREATEDB`.

## Release and image

The `crewdesk image` workflow (`.github/workflows/crewdesk-image.yml`) runs the tests against
PostgreSQL, then builds `linux/amd64` and `linux/arm64` images and pushes them to
`ghcr.io/<owner>/crewdesk` when a release with a `crewdesk-v*` tag is published, when such a tag is
pushed, or by hand. Tag `crewdesk-v1.2.3` publishes `1.2.3`, `1.2`, `latest` and `sha-<short sha>`.
The `crewdesk-v` prefix keeps these tags apart from the desktop app's `v*.*.*` release tags.
