import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BACKENDS, call, field, type Harness, items, num, openHarness, pluck, testConfig, text } from "./harness";

const V = "/api/v1";

for (const backend of BACKENDS) {
  describe(`crewdesk API on ${backend}`, () => {
    let h: Harness;

    beforeAll(async () => {
      h = await openHarness(backend);
    });
    afterAll(async () => {
      await h.close();
    });

    async function agent(name: string, provider = "codex"): Promise<string> {
      const reply = await call(h.api, "POST", `${V}/agents`, { name, provider, model: "gpt-5.5" });
      expect(reply.status).toBe(201);
      return text(reply, "id");
    }

    test("healthz reports the database", async () => {
      const reply = await call(h.api, "GET", "/healthz");
      expect(reply.status).toBe(200);
      expect(field(reply, "status")).toBe("ok");
      expect(field(reply, "database", "dialect")).toBe(backend);
      expect(field(reply, "database", "reachable")).toBe(true);
      expect(field(reply, "database", "schemaVersion")).toBe(1);
    });

    test("agents: create, read, list, update, archive filter, delete", async () => {
      const created = await call(h.api, "POST", `${V}/agents`, {
        name: "Ada",
        provider: "claude",
        model: "claude-opus-5",
        title: "Reviewer",
        workspacePath: "/home/ada",
      });
      expect(created.status).toBe(201);
      const id = text(created, "id");
      expect(id).toMatch(/^[0-9a-f-]{36}$/u);
      expect(field(created, "archived")).toBe(false);
      expect(field(created, "reasoningEffort")).toBeNull();
      expect(Date.parse(text(created, "createdAt"))).not.toBeNaN();

      expect(field(await call(h.api, "GET", `${V}/agents/${id}`), "name")).toBe("Ada");

      const updated = await call(h.api, "PATCH", `${V}/agents/${id}`, { title: "Lead", archived: true });
      expect(updated.status).toBe(200);
      expect(field(updated, "title")).toBe("Lead");
      expect(field(updated, "archived")).toBe(true);

      const active = await call(h.api, "GET", `${V}/agents`);
      expect(pluck(active, "id").includes(id)).toBe(false);
      const archived = await call(h.api, "GET", `${V}/agents?archived=true&provider=claude`);
      expect(pluck(archived, "id")).toEqual([id]);

      expect((await call(h.api, "DELETE", `${V}/agents/${id}`)).status).toBe(204);
      expect((await call(h.api, "GET", `${V}/agents/${id}`)).status).toBe(404);
      expect((await call(h.api, "DELETE", `${V}/agents/${id}`)).status).toBe(404);
    });

    test("agents: duplicate names conflict and bodies are validated", async () => {
      await agent("Unique");
      const duplicate = await call(h.api, "POST", `${V}/agents`, { name: "Unique", provider: "grok", model: "grok-5" });
      expect(duplicate.status).toBe(409);
      expect(field(duplicate, "error", "code")).toBe("conflict");

      const invalid = await call(h.api, "POST", `${V}/agents`, { name: "", provider: "Not A Provider", extra: 1 });
      expect(invalid.status).toBe(400);
      expect(field(invalid, "error", "code")).toBe("validation_failed");
      const paths = items(invalid, "error", "details").map((d) => field(d, "path"));
      expect(paths).toContain("body.name");
      expect(paths).toContain("body.provider");
      expect(paths).toContain("body.model");

      const notJson = await call(h.api, "POST", `${V}/agents`, "{oops");
      expect(field(notJson, "error", "code")).toBe("bad_request");

      const wrongType = await h.api.fetch(
        new Request(`http://api.test${V}/agents`, {
          method: "POST",
          body: "x",
          headers: { "content-type": "text/plain" },
        }),
      );
      expect(wrongType.status).toBe(415);

      const emptyPatch = await call(h.api, "PATCH", `${V}/agents/whatever`, {});
      expect(emptyPatch.status).toBe(400);
    });

    test("pagination walks every page in creation order", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.push(await agent(`Page ${i}`, "opencode"));
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const suffix: string = cursor ? `&cursor=${cursor}` : "";
        const reply = await call(h.api, "GET", `${V}/agents?provider=opencode&limit=2${suffix}`);
        seen.push(...pluck(reply, "id").map(String));
        const next = field(reply, "nextCursor");
        cursor = typeof next === "string" ? next : null;
      } while (cursor);
      expect(seen).toEqual(ids);
      expect((await call(h.api, "GET", `${V}/agents?limit=0`)).status).toBe(400);
    });

    test("agent tasks: create, update, close, closed task rejects changes", async () => {
      const agentId = await agent("Tasker");
      const created = await call(h.api, "POST", `${V}/agents/${agentId}/tasks`, { title: "Fix the build" });
      expect(created.status).toBe(201);
      const taskId = text(created, "id");
      expect(field(created, "origin")).toBe("user");
      expect(field(created, "closed")).toBe(false);

      const done = await call(h.api, "PATCH", `${V}/tasks/${taskId}`, { outcome: "completed" });
      expect(field(done, "outcome")).toBe("completed");

      const closed = await call(h.api, "POST", `${V}/tasks/${taskId}/close`);
      expect(field(closed, "closed")).toBe(true);
      expect((await call(h.api, "POST", `${V}/tasks/${taskId}/close`)).status).toBe(409);
      expect((await call(h.api, "PATCH", `${V}/tasks/${taskId}`, { title: "Again" })).status).toBe(409);

      const open = await call(h.api, "GET", `${V}/agents/${agentId}/tasks?open=true`);
      expect(field(open, "data")).toEqual([]);
      const all = await call(h.api, "GET", `${V}/agents/${agentId}/tasks`);
      expect(items(all).length).toBe(1);
      expect((await call(h.api, "GET", `${V}/agents/missing/tasks`)).status).toBe(404);
    });

    test("messages: fan-out, FIFO claim, pause and resume, status transitions", async () => {
      const sender = await agent("Sender");
      const a = await agent("Worker A");
      const b = await agent("Worker B");

      const sent = await call(h.api, "POST", `${V}/messages`, {
        recipientAgentIds: [a, b],
        senderKind: "agent",
        senderAgentId: sender,
        text: "first",
      });
      expect(sent.status).toBe(201);
      expect(pluck(sent, "status")).toEqual(["queued", "queued"]);
      await call(h.api, "POST", `${V}/messages`, { recipientAgentIds: [a], text: "second" });

      expect(field(await call(h.api, "GET", `${V}/agents/${a}/queue`), "queued")).toBe(2);

      await call(h.api, "POST", `${V}/agents/${a}/queue/pause`);
      const paused = await call(h.api, "POST", `${V}/agents/${a}/queue/claim`);
      expect(paused.status).toBe(204);
      const resumed = await call(h.api, "POST", `${V}/agents/${a}/queue/resume`);
      expect(field(resumed, "paused")).toBe(false);

      const first = await call(h.api, "POST", `${V}/agents/${a}/queue/claim`);
      expect(field(first, "text")).toBe("first");
      expect(field(first, "status")).toBe("delivered");
      const second = await call(h.api, "POST", `${V}/agents/${a}/queue/claim`);
      expect(field(second, "text")).toBe("second");
      expect((await call(h.api, "POST", `${V}/agents/${a}/queue/claim`)).status).toBe(204);

      const id = text(first, "id");
      expect(field(await call(h.api, "PATCH", `${V}/messages/${id}`, { status: "completed" }), "status")).toBe(
        "completed",
      );
      expect((await call(h.api, "PATCH", `${V}/messages/${id}`, { status: "failed" })).status).toBe(409);

      const delivered = await call(h.api, "GET", `${V}/agents/${a}/messages?status=delivered`);
      expect(pluck(delivered, "text")).toEqual(["second"]);
    });

    test("messages: concurrent claims never hand out one message twice", async () => {
      const worker = await agent("Busy worker");
      for (let i = 0; i < 10; i++)
        await call(h.api, "POST", `${V}/messages`, { recipientAgentIds: [worker], text: `m${i}` });
      const replies = await Promise.all(
        Array.from({ length: 15 }, () => call(h.api, "POST", `${V}/agents/${worker}/queue/claim`)),
      );
      const claimed = replies.filter((r) => r.status === 200).map((r) => field(r, "id"));
      expect(claimed.length).toBe(10);
      expect(new Set(claimed).size).toBe(10);
    });

    test("messages: a missing recipient rolls the whole send back", async () => {
      const real = await agent("Real recipient");
      const reply = await call(h.api, "POST", `${V}/messages`, { recipientAgentIds: [real, "ghost"], text: "hi" });
      expect(reply.status).toBe(404);
      expect(field(await call(h.api, "GET", `${V}/agents/${real}/queue`), "queued")).toBe(0);
      const badSender = await call(h.api, "POST", `${V}/messages`, {
        recipientAgentIds: [real],
        senderKind: "agent",
        text: "x",
      });
      expect(badSender.status).toBe(400);
    });

    test("channels: members, revision checks, messages in sequence, tasks", async () => {
      const lead = await agent("Lead");
      const helper = await agent("Helper");
      const outsider = await agent("Outsider");
      const created = await call(h.api, "POST", `${V}/channels`, {
        name: "launch",
        title: "Launch plan",
        memberAgentIds: [helper],
        leadAgentId: lead,
      });
      expect(created.status).toBe(201);
      const channelId = text(created, "id");
      expect(field(created, "memberAgentIds")).toEqual([lead, helper]);
      expect(field(created, "revision")).toBe(1);

      expect((await call(h.api, "PATCH", `${V}/channels/${channelId}`, { title: "x", revision: 7 })).status).toBe(409);
      const renamed = await call(h.api, "PATCH", `${V}/channels/${channelId}`, { title: "Launch v2", revision: 1 });
      expect(field(renamed, "revision")).toBe(2);
      expect((await call(h.api, "POST", `${V}/channels`, { name: "launch" })).status).toBe(409);
      expect((await call(h.api, "POST", `${V}/channels`, { name: "bad", memberAgentIds: ["ghost"] })).status).toBe(404);

      const posts = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          call(h.api, "POST", `${V}/channels/${channelId}/messages`, {
            authorId: "me",
            authorName: "Me",
            text: `hello ${i}`,
          }),
        ),
      );
      expect(posts.every((p) => p.status === 201)).toBe(true);
      const sequences = posts.map((p) => num(p, "sequence")).sort((x, y) => x - y);
      expect(sequences).toEqual([1, 2, 3, 4, 5, 6]);

      const after = await call(h.api, "GET", `${V}/channels/${channelId}/messages?afterSequence=4`);
      expect(pluck(after, "sequence")).toEqual([5, 6]);
      const firstPage = await call(h.api, "GET", `${V}/channels/${channelId}/messages?limit=4`);
      expect(field(firstPage, "nextCursor")).toBe("4");

      const task = await call(h.api, "POST", `${V}/channels/${channelId}/tasks`, {
        instruction: "Write the release notes",
        ownerAgentId: helper,
      });
      expect(task.status).toBe(201);
      const taskId = text(task, "id");
      expect(field(task, "state")).toBe("queued");
      expect(
        (await call(h.api, "POST", `${V}/channels/${channelId}/tasks`, { instruction: "x", ownerAgentId: outsider }))
          .status,
      ).toBe(409);

      const running = await call(h.api, "PATCH", `${V}/channels/${channelId}/tasks/${taskId}`, {
        state: "running",
        revision: 1,
      });
      expect(field(running, "revision")).toBe(2);
      const stale = await call(h.api, "PATCH", `${V}/channels/${channelId}/tasks/${taskId}`, {
        state: "paused",
        revision: 1,
      });
      expect(stale.status).toBe(409);
      await call(h.api, "PATCH", `${V}/channels/${channelId}/tasks/${taskId}`, { state: "completed" });
      expect(
        (await call(h.api, "PATCH", `${V}/channels/${channelId}/tasks/${taskId}`, { state: "running" })).status,
      ).toBe(409);

      const reply = await call(h.api, "POST", `${V}/channels/${channelId}/messages`, {
        authorKind: "agent",
        authorId: helper,
        authorName: "Helper",
        taskId,
        text: "done",
      });
      expect(field(reply, "taskId")).toBe(taskId);
      const listed = await call(h.api, "GET", `${V}/channels/${channelId}/tasks?state=completed`);
      expect(items(listed).length).toBe(1);

      await call(h.api, "PATCH", `${V}/channels/${channelId}`, { archived: true });
      const archivedPost = await call(h.api, "POST", `${V}/channels/${channelId}/messages`, {
        authorId: "me",
        authorName: "Me",
        text: "late",
      });
      expect(archivedPost.status).toBe(409);
      expect(items(await call(h.api, "GET", `${V}/channels?archived=true`)).length).toBe(1);

      expect((await call(h.api, "DELETE", `${V}/agents/${helper}`)).status).toBe(204);
      expect(field(await call(h.api, "GET", `${V}/channels/${channelId}`), "memberAgentIds")).toEqual([lead]);
      expect((await call(h.api, "DELETE", `${V}/channels/${channelId}`)).status).toBe(204);
    });

    test("attachments: metadata needs an owner that exists", async () => {
      const owner = await agent("File owner");
      const created = await call(h.api, "POST", `${V}/attachments`, {
        ownerKind: "agent",
        ownerId: owner,
        name: "report.pdf",
        path: "/data/report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1234,
        sha256: "a".repeat(64),
      });
      expect(created.status).toBe(201);
      expect(field(created, "sizeBytes")).toBe(1234);
      const id = text(created, "id");
      const listed = await call(h.api, "GET", `${V}/attachments?ownerKind=agent&ownerId=${owner}`);
      expect(pluck(listed, "id")).toEqual([id]);
      expect(
        (
          await call(h.api, "POST", `${V}/attachments`, {
            ownerKind: "channel",
            ownerId: "ghost",
            name: "x",
            path: "/x",
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await call(h.api, "POST", `${V}/attachments`, {
            ownerKind: "agent",
            ownerId: owner,
            name: "x",
            path: "/x",
            sha256: "nope",
          })
        ).status,
      ).toBe(400);
      expect((await call(h.api, "DELETE", `${V}/attachments/${id}`)).status).toBe(204);
      expect((await call(h.api, "GET", `${V}/attachments/${id}`)).status).toBe(404);
    });

    test("stats count rows; unknown routes and methods answer JSON errors", async () => {
      const stats = await call(h.api, "GET", `${V}/stats`);
      expect(typeof field(stats, "agents")).toBe("number");
      const missing = await call(h.api, "GET", `${V}/nothing`);
      expect(missing.status).toBe(404);
      expect(field(missing, "error", "code")).toBe("not_found");
      const method = await call(h.api, "PUT", `${V}/agents`);
      expect(method.status).toBe(405);
    });
  });

  describe(`bearer auth on ${backend}`, () => {
    let h: Harness;
    const token = "test-token-0123456789";

    beforeAll(async () => {
      h = await openHarness(backend, testConfig({ apiToken: token, corsOrigin: "https://app.example" }));
    });
    afterAll(async () => {
      await h.close();
    });

    test("API routes need the token; health and docs do not", async () => {
      const denied = await call(h.api, "GET", `${V}/agents`);
      expect(denied.status).toBe(401);
      expect(field(denied, "error", "code")).toBe("unauthorized");
      expect(denied.headers.get("www-authenticate")).toContain("Bearer");
      expect((await call(h.api, "GET", `${V}/agents`, undefined, { authorization: "Bearer wrong" })).status).toBe(401);
      const allowed = await call(h.api, "GET", `${V}/agents`, undefined, { authorization: `Bearer ${token}` });
      expect(allowed.status).toBe(200);
      expect(allowed.headers.get("access-control-allow-origin")).toBe("https://app.example");
      expect((await call(h.api, "GET", "/healthz")).status).toBe(200);
      const spec = await h.api.fetch(new Request("http://api.test/openapi.yaml"));
      expect(spec.status).toBe(200);
      expect(await spec.text()).toContain("openapi: 3.1.0");
      expect((await h.api.fetch(new Request("http://api.test/docs"))).status).toBe(200);
    });
  });
}
