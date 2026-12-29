import { test } from "node:test";
import assert from "node:assert/strict";
import { taskHostsFromEnv } from "../src/mcp.ts";
import { Conflict } from "../src/memory.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { withServer, token, fake, clientToken, login, postForm } from "./helpers.ts";

const api = (base: string, path: string, init: RequestInit = {}) =>
  fetch(base + path, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
  });

const body = { title: "Backups", content: "Nightly pg_dump goes to Keybase.", kind: "decision", tags: ["backup"], source: "test" };

test("API requires the bearer token", () =>
  withServer(async ({ base }) => {
    assert.equal((await fetch(`${base}/api/memories`)).status, 401);
    assert.equal((await api(base, "/api/memories", { headers: { authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 401);
  }));

test("API remembers, searches, supersedes and returns history", () =>
  withServer(async ({ base }) => {
    const created = await api(base, "/api/memories", { method: "POST", body: JSON.stringify(body) });
    assert.equal(created.status, 201);
    const m = await created.json();

    const found = await (await api(base, "/api/memories?q=keybase&tag=backup")).json();
    assert.deepEqual(found.map((x: any) => x.id), [m.id]);

    const next = await (
      await api(base, `/api/memories/${m.id}/supersede`, { method: "POST", body: JSON.stringify({ ...body, content: "Nightly pg_dump goes to Keybase and the NAS." }) })
    ).json();
    assert.equal(next.supersedes, m.id);

    const again = await api(base, `/api/memories/${m.id}/supersede`, { method: "POST", body: JSON.stringify(body) });
    assert.equal(again.status, 409);

    const history = await (await api(base, `/api/memories/${next.id}/history`)).json();
    assert.deepEqual(history.map((x: any) => x.id), [m.id, next.id]);

    const all = await (await api(base, "/api/memories?q=keybase&all=true")).json();
    assert.equal(all.length, 2);
  }));

test("every write is answered only once it is committed, so the next request already sees it", async () => {
  const events: string[] = [];
  const committing = async () => {
    await new Promise((r) => setTimeout(r, 30));
    events.push("committed");
  };
  await withServer(async ({ base }) => {
    const cookie = await login(base);
    const write = async (what: string, status: number, send: () => Promise<Response>) => {
      events.length = 0;
      const res = await send();
      events.push("answered");
      assert.equal(res.status, status, what);
      assert.deepEqual(events, ["committed", "answered"], what);
      return res;
    };
    const post = (path: string, data: unknown) => () => api(base, path, { method: "POST", body: JSON.stringify(data) });
    const form = (path: string, fields: Record<string, string>) => () => postForm(base, path, cookie, fields);

    const m = await (await write("remember", 201, post("/api/memories", body))).json();
    const next = await (await write("supersede", 201, post(`/api/memories/${m.id}/supersede`, body))).json();
    await write("retract", 201, post(`/api/memories/${next.id}/retract`, { reason: "wrong", source: "test" }));
    await write("jot", 201, post("/api/jot", { text: "a thought" }));
    await write("events", 201, post("/api/events", [{ kind: "skill", name: "x", source: "test" }]));

    const page = (await write("the dashboard's jot", 303, form("/memories", { content: "from the page" }))).headers.get("location")!;
    const edited = await write("the dashboard's supersede", 303, form(`${page}/supersede`, { title: "New", content: "text", kind: "note", tags: "" }));
    await write("the dashboard's retract", 303, form(`${edited.headers.get("location")}/retract`, { reason: "wrong" }));
  }, { committing });
});

test("a write that fails to commit is answered as an error, never as stored", async () => {
  await withServer(async ({ base }) => {
    const res = await api(base, "/api/memories", { method: "POST", body: JSON.stringify(body) });
    assert.equal(res.status, 409);
  }, { committing: async () => Promise.reject(new Conflict("changed meanwhile")) });
});

test("API search logs its query unless asked not to with log=false", () =>
  withServer(async ({ base, db }) => {
    const m = await (await api(base, "/api/memories", { method: "POST", body: JSON.stringify(body) })).json();
    const logged = () => db.query("select detail from event where kind = 'tool_call' and name = 'search_memories' order by id");

    const quiet = await (await api(base, "/api/memories?q=keybase&log=false")).json();
    assert.deepEqual(quiet.map((x: any) => x.id), [m.id]);
    assert.equal((await logged()).rows.length, 0);

    await api(base, "/api/memories?q=keybase");
    const { rows } = await logged();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].detail.query, "keybase");
  }));

test("API maps errors to status codes", () =>
  withServer(async ({ base }) => {
    const secret = await api(base, "/api/memories", { method: "POST", body: JSON.stringify({ ...body, content: fake.githubToken() }) });
    assert.equal(secret.status, 422);
    assert.match((await secret.json()).error, /secret/);
    assert.equal((await api(base, "/api/memories", { method: "POST", body: JSON.stringify({ ...body, title: "" }) })).status, 400);
    assert.equal((await api(base, "/api/memories", { method: "POST", body: "{not json" })).status, 400);
    assert.equal((await api(base, "/api/memories/0193f5b2-7c4e-7a10-9d3b-2f6c8e1a4b5d")).status, 404);
    assert.equal((await api(base, "/api/memories/not-a-uuid")).status, 400);
  }));

test("MCP tools remember, search, supersede and retract, and log each call", () =>
  withServer(async ({ base, db }) => {
    const client = new Client({ name: "test", version: "0" });
    const headers = { authorization: `Bearer ${token}`, "user-agent": "test-agent/1.0" };
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
    try {
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(names, ["get_memory", "get_memory_history", "list_spaces", "retract_memory", "save_memory", "search_memories", "supersede_memory"]);

      const call = async (name: string, args: Record<string, unknown>) => {
        const r: any = await client.callTool({ name, arguments: args });
        return { isError: r.isError ?? false, data: r.structuredContent, text: r.content[0].text as string };
      };

      const m = (await call("save_memory", body)).data;
      assert.equal(m.title, "Backups");

      const found = await call("search_memories", { query: "keybase" });
      assert.deepEqual(found.data.memories.map((x: any) => x.id), [m.id]);

      const next = (await call("supersede_memory", { id: m.id, ...body, content: "Keybase and the NAS." })).data;
      assert.equal(next.supersedes, m.id);

      const history = await call("get_memory_history", { id: m.id });
      assert.deepEqual(history.data.memories.map((x: any) => x.id), [m.id, next.id]);

      const retracted = await call("retract_memory", { id: next.id, reason: "No longer backing up.", source: "test" });
      assert.equal(retracted.data.kind, "retraction");
      assert.deepEqual((await call("search_memories", { query: "keybase" })).data.memories, []);

      const { rows } = await db.query("select name, source, detail from event where kind = 'tool_call' and name = 'search_memories' order by id");
      assert.equal(rows[0].detail.query, "keybase");
      assert.deepEqual(rows[0].detail.ids, [m.id]);
      assert.equal(rows[0].source, "test-agent");

      const secret = await call("save_memory", { ...body, content: fake.githubToken() });
      assert.equal(secret.isError, true);
      assert.match(secret.text, /secret/);
    } finally {
      await client.close();
    }
  }));

test("API records usage events in batches, once per key", () =>
  withServer(async ({ base, db }) => {
    const batch = [
      { kind: "skill", name: "pr-brief", source: "claude-code", key: "toolu_a", occurredAt: "2026-11-20T10:00:00Z" },
      { kind: "skill", name: "artifact-design", source: "claude-code", key: "toolu_b" },
    ];
    const first = await api(base, "/api/events", { method: "POST", body: JSON.stringify(batch) });
    assert.equal(first.status, 201);
    assert.deepEqual(await first.json(), { recorded: 2 });
    assert.deepEqual(await (await api(base, "/api/events", { method: "POST", body: JSON.stringify(batch) })).json(), { recorded: 0 });
    const { rows } = await db.query("select occurred_at from event where key = 'toolu_a'");
    assert.equal(rows[0].occurred_at.toISOString(), "2026-11-20T10:00:00.000Z");
    assert.equal((await api(base, "/api/events", { method: "POST", body: JSON.stringify([{ kind: "Bad Kind", name: "x", source: "y" }]) })).status, 400);
  }));

test("API returns usage metrics as JSON for other dashboards", () =>
  withServer(async ({ base }) => {
    assert.equal((await fetch(`${base}/api/metrics`)).status, 401);
    const res = await api(base, "/api/metrics");
    assert.equal(res.status, 200);
    const m = await res.json();
    assert.equal(typeof m.totals.current, "number");
    assert.ok(Array.isArray(m.neverRecalled));
  }));

test("API jots free text the way the dashboard does", () =>
  withServer(async ({ base }) => {
    const res = await api(base, "/api/jot", { method: "POST", body: JSON.stringify({ text: "decision: Pulse is the one dashboard\nOpenBrain pages live in Pulse. #dashboard", source: "pulse" }) });
    assert.equal(res.status, 201);
    const m = await res.json();
    assert.equal(m.title, "Pulse is the one dashboard");
    assert.equal(m.kind, "decision");
    assert.deepEqual(m.tags, ["dashboard"]);
    assert.equal(m.source, "pulse");
    assert.equal((await api(base, "/api/jot", { method: "POST", body: JSON.stringify({ text: "  " }) })).status, 400);
  }));

test("remember and supersede are stamped with the calling client unless the caller names one", () =>
  withServer(async ({ base }) => {
    const as = (bearerToken: string, agent = "test-agent/1.0") => ({ authorization: `Bearer ${bearerToken}`, "user-agent": agent });
    const post = async (path: string, headers: Record<string, string>, data: object) =>
      (await api(base, path, { method: "POST", headers, body: JSON.stringify(data) })).json();

    const viaClient = await post("/api/memories", as(clientToken.token), body);
    assert.equal(viaClient.metadata.client, clientToken.client);

    const viaPerson = await post("/api/memories", as(token), { ...body, title: "Person token" });
    assert.equal(viaPerson.metadata.client, "test-agent");

    const named = await post("/api/memories", as(clientToken.token), { ...body, title: "Named", metadata: { client: "my-script", model: "x" } });
    assert.deepEqual(named.metadata, { client: "my-script", model: "x" });

    const next = await post(`/api/memories/${viaPerson.id}/supersede`, as(clientToken.token), { ...body, metadata: { model: "y" } });
    assert.deepEqual(next.metadata, { model: "y", client: clientToken.client });
  }));

test("each version records the client that wrote it, which the caller can't set or fake", () =>
  withServer(async ({ base }) => {
    const as = (bearerToken: string) => ({ authorization: `Bearer ${bearerToken}`, "user-agent": "test-agent/1.0" });
    const post = async (path: string, headers: Record<string, string>, data: object) =>
      (await api(base, path, { method: "POST", headers, body: JSON.stringify(data) })).json();

    const forged = await post("/api/memories", as(clientToken.token), { ...body, writer: "claude-code-x", metadata: { client: "claude-code-x" } });
    assert.equal(forged.writer, clientToken.client);
    assert.equal(forged.metadata.client, "claude-code-x");

    const next = await post(`/api/memories/${forged.id}/supersede`, as(token), { ...body, writer: clientToken.client });
    assert.equal(next.writer, "test-agent");

    const read = await (await api(base, `/api/memories/${forged.id}`, { headers: as(token) })).json();
    assert.equal(read.writer, clientToken.client);
    const history = await (await api(base, `/api/memories/${next.id}/history`, { headers: as(token) })).json();
    assert.deepEqual(history.map((m: { writer: string }) => m.writer), [clientToken.client, "test-agent"]);
  }));

test("MCP remembers are stamped with the client token's client", () =>
  withServer(async ({ base }) => {
    const client = new Client({ name: "test", version: "0" });
    const headers = { authorization: `Bearer ${clientToken.token}`, "user-agent": "test-agent/1.0" };
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
    try {
      const r: any = await client.callTool({ name: "save_memory", arguments: body });
      assert.equal(r.structuredContent.metadata.client, clientToken.client);
    } finally {
      await client.close();
    }
  }));

test("an X-OpenBrain-Model header is stamped as metadata.model unless the caller names a model", () =>
  withServer(async ({ base }) => {
    const headers = { authorization: `Bearer ${clientToken.token}`, "x-openbrain-model": "qwen-test" };
    const post = async (path: string, data: object) =>
      (await api(base, path, { method: "POST", headers, body: JSON.stringify(data) })).json();

    const stamped = await post("/api/memories", body);
    assert.deepEqual(stamped.metadata, { client: clientToken.client, model: "qwen-test" });

    const named = await post("/api/memories", { ...body, title: "Named model", metadata: { model: "x" } });
    assert.deepEqual(named.metadata, { model: "x", client: clientToken.client });

    const next = await post(`/api/memories/${stamped.id}/supersede`, body);
    assert.equal(next.metadata.model, "qwen-test");

    const without = await (await api(base, "/api/memories", { method: "POST", headers: { authorization: `Bearer ${clientToken.token}` }, body: JSON.stringify({ ...body, title: "No header" }) })).json();
    assert.equal(without.metadata.model, undefined);
  }));

test("MCP remembers are stamped with the X-OpenBrain-Model header", () =>
  withServer(async ({ base }) => {
    const client = new Client({ name: "test", version: "0" });
    const headers = { authorization: `Bearer ${clientToken.token}`, "x-openbrain-model": "qwen-test" };
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
    try {
      const r: any = await client.callTool({ name: "save_memory", arguments: body });
      assert.equal(r.structuredContent.metadata.model, "qwen-test");
    } finally {
      await client.close();
    }
  }));

const taskHosts = ["atlas", "forge"];

test("file_task is offered, and named to the client, only where TASK_HOSTS lists the machines that run tasks", async () => {
  const offered = async (options: { taskHosts?: string[] }) => {
    let found = { tool: false, instructions: "" };
    await withServer(async ({ base }) => {
      const client = new Client({ name: "test", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      const { tools } = await client.listTools();
      found = { tool: tools.some((t) => t.name === "file_task"), instructions: client.getInstructions() + JSON.stringify(tools) };
      await client.close();
    }, options);
    return found;
  };
  for (const options of [{}, { taskHosts: [] }]) {
    const { tool, instructions } = await offered(options);
    assert.equal(tool, false);
    assert.doesNotMatch(instructions, /file_task|house's agents/);
  }
  const { tool, instructions } = await offered({ taskHosts });
  assert.equal(tool, true);
  assert.match(instructions, /call file_task/);
});

test("TASK_HOSTS is a comma-separated list of names, kept lowercase as tags are; unset or empty, there are none", () => {
  assert.deepEqual(taskHostsFromEnv({}), []);
  assert.deepEqual(taskHostsFromEnv({ TASK_HOSTS: "" }), []);
  assert.deepEqual(taskHostsFromEnv({ TASK_HOSTS: " Atlas, forge ," }), ["atlas", "forge"]);
});

test("MCP file_task files an open household task with its severity, and the chat it came from", () =>
  withServer(async ({ base }) => {
    const chat = "33333333-3333-4333-8333-333333333333";
    const client = new Client({ name: "test", version: "0" });
    const headers = { authorization: `Bearer ${token}`, "x-openwebui-chat-id": chat };
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
    try {
      const r: any = await client.callTool({ name: "file_task", arguments: { title: "Say hello", brief: "Reply with one line.", severity: "high" } });
      const task = r.structuredContent;
      assert.equal(task.kind, "task");
      assert.equal(task.space, "household");
      assert.deepEqual(task.tags, ["task", "open", "high"]);
      assert.equal(task.content, "Reply with one line.");
      assert.equal(task.metadata.chat_id, chat);
      assert.match(r.content[0].text, /household/);

      const local: any = await client.callTool({ name: "file_task", arguments: { title: "Local", brief: "Only local models.", severity: "critical", local: true } });
      assert.deepEqual(local.structuredContent.tags, ["task", "open", "critical", "local"]);

      const bad: any = await client.callTool({ name: "file_task", arguments: { title: "Bad", brief: "x", severity: "urgent" } });
      assert.equal(bad.isError, true);
    } finally {
      await client.close();
    }
  }, { taskHosts }));

test("MCP file_task tags a task for one host, and refuses a host the house doesn't have", () =>
  withServer(async ({ base }) => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    try {
      const r: any = await client.callTool({ name: "file_task", arguments: { title: "On atlas", brief: "Run it on atlas.", severity: "low", local: true, host: "atlas" } });
      assert.deepEqual(r.structuredContent.tags, ["task", "open", "low", "local", "host:atlas"]);
      assert.match(r.content[0].text, /on atlas/);

      const bad: any = await client.callTool({ name: "file_task", arguments: { title: "Bad", brief: "x", severity: "low", host: "laptop" } });
      assert.equal(bad.isError, true);
    } finally {
      await client.close();
    }
  }, { taskHosts }));

test("MCP file_task ignores a chat id header that isn't a UUID", () =>
  withServer(async ({ base }) => {
    const client = new Client({ name: "test", version: "0" });
    const headers = { authorization: `Bearer ${token}`, "x-openwebui-chat-id": "../not-a-chat" };
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
    try {
      const r: any = await client.callTool({ name: "file_task", arguments: { title: "No chat", brief: "x", severity: "normal" } });
      assert.equal(r.structuredContent.metadata.chat_id, undefined);
    } finally {
      await client.close();
    }
  }, { taskHosts }));
