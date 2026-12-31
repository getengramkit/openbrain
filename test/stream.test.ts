import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { Accounts, poolOpen } from "../src/accounts.ts";
import { createHandler } from "../src/http.ts";
import { MemoryFeed, type MemoryEvent } from "../src/stream.ts";
import { appUrl, ownerUrl, token, other } from "./helpers.ts";

// Notifications only go out when a transaction commits, so these tests run against committed rows
// (the rest of the suite rolls back) and remove them afterwards.
const pool = new pg.Pool({ connectionString: appUrl, max: 10 });
const agent = "stream-test";
const created: string[] = [];
let warnings: string[] = [];

after(async () => {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  // Memories cannot be deleted while triggers are on; this session skips them, as break glass would.
  await db.query("set session_replication_role = replica");
  await db.query("delete from memory where id = any($1)", [created]);
  await db.query("delete from event where source = $1", [agent]);
  await db.end();
  await pool.end();
});

type Served = { base: string; feed: MemoryFeed };

async function withStream(fn: (s: Served) => Promise<void>, options: { streamPingMs?: number; connectionString?: string } = {}) {
  warnings = [];
  const feed = new MemoryFeed(options.connectionString ?? appUrl, { minDelayMs: 20, maxDelayMs: 100, warn: (m) => warnings.push(m) });
  await feed.start();
  const server = createServer(createHandler({ accounts: new Accounts(pool), open: poolOpen(pool), feed, streamPingMs: options.streamPingMs }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn({ base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, feed });
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await feed.stop();
  }
}

const as = (bearer: string, init: RequestInit = {}): RequestInit => ({
  ...init,
  headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", "user-agent": agent, ...init.headers },
});

async function post(base: string, bearer: string, path: string, body: unknown) {
  const res = await fetch(base + path, as(bearer, { method: "POST", body: JSON.stringify(body) }));
  const json = await res.json();
  assert.equal(res.status, 201, JSON.stringify(json));
  created.push(json.id);
  return json;
}

const remember = (base: string, bearer: string, m: Partial<Record<string, unknown>> = {}) =>
  post(base, bearer, "/api/memories", { title: "Stream test", content: "Something to stream.", kind: "note", tags: [], source: agent, ...m });

// An open /api/stream: its raw text so far, and the memory events parsed out of it.
async function listen(base: string, bearer: string, query = "") {
  const abort = new AbortController();
  const res = await fetch(`${base}/api/stream${query}`, as(bearer, { signal: abort.signal }));
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const state = { raw: "" };
  const done = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        state.raw += decoder.decode(value, { stream: true });
      }
    } catch {
      // aborted by close()
    }
  })();
  const events = (): MemoryEvent[] =>
    [...state.raw.matchAll(/^event: memory\ndata: (.+)\n\n/gm)].map((m) => JSON.parse(m[1]!));
  return {
    res,
    state,
    events,
    close: async () => {
      abort.abort();
      await done;
    },
  };
}

async function until(what: string, check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("the stream needs a bearer token", () =>
  withStream(async ({ base }) => {
    assert.equal((await fetch(`${base}/api/stream`)).status, 401);
    assert.equal((await fetch(`${base}/api/stream`, as("wrong"))).status, 401);
  }));

test("the stream is a plain event stream: no length, compression or caching", () =>
  withStream(async ({ base }) => {
    const s = await listen(base, token);
    try {
      assert.equal(s.res.status, 200);
      assert.match(s.res.headers.get("content-type")!, /^text\/event-stream/);
      assert.equal(s.res.headers.get("content-length"), null);
      assert.equal(s.res.headers.get("content-encoding"), null);
      assert.match(s.res.headers.get("cache-control")!, /no-cache/);
      assert.match(s.res.headers.get("cache-control")!, /no-transform/);
      assert.equal(s.res.headers.get("x-accel-buffering"), "no");
    } finally {
      await s.close();
    }
  }));

test("a new memory produces exactly one event with its id, kind, space, tags and title", () =>
  withStream(async ({ base }) => {
    const s = await listen(base, token);
    try {
      const m = await remember(base, token, { title: "One event", kind: "decision", tags: ["a", "b"] });
      await until("the event", () => s.events().length > 0);
      await pause(300);
      assert.deepEqual(s.events(), [{ id: m.id, kind: "decision", space: m.space, tags: ["a", "b"], title: "One event" }]);
    } finally {
      await s.close();
    }
  }));

test("a superseding memory emits its own event", () =>
  withStream(async ({ base }) => {
    const s = await listen(base, token);
    try {
      const first = await remember(base, token, { title: "Before" });
      const next = await post(base, token, `/api/memories/${first.id}/supersede`, {
        title: "After", content: "Changed.", kind: "note", tags: ["x"], source: agent,
      });
      await until("two events", () => s.events().length >= 2);
      assert.deepEqual(s.events().map((e) => [e.id, e.title]), [[first.id, "Before"], [next.id, "After"]]);
    } finally {
      await s.close();
    }
  }));

test("a memory in another person's space is never delivered; household memories reach everyone", () =>
  withStream(async ({ base }) => {
    const mine = await listen(base, token);
    const theirs = await listen(base, other.token);
    try {
      const private_ = await remember(base, other.token, { title: "Other's private" });
      const shared = await remember(base, other.token, { title: "Shared", space: "household" });
      const own = await remember(base, token, { title: "Mine" });
      await until("owner's events", () => mine.events().length >= 2);
      await until("other's events", () => theirs.events().length >= 2);
      await pause(200);
      assert.deepEqual(mine.events().map((e) => e.id), [shared.id, own.id]);
      assert.deepEqual(theirs.events().map((e) => e.id), [private_.id, shared.id]);
    } finally {
      await mine.close();
      await theirs.close();
    }
  }));

test("kind and tags filters narrow what is delivered", () =>
  withStream(async ({ base }) => {
    const s = await listen(base, token, "?kind=task&tags=task,open");
    try {
      await remember(base, token, { title: "wrong kind", kind: "note", tags: ["task", "open"] });
      await remember(base, token, { title: "missing tag", kind: "task", tags: ["task"] });
      await remember(base, token, { title: "closed", kind: "task", tags: ["task", "done"] });
      const wanted = await remember(base, token, { title: "open task", kind: "task", tags: ["task", "open", "extra"] });
      await until("the matching event", () => s.events().length > 0);
      await pause(200);
      assert.deepEqual(s.events().map((e) => e.id), [wanted.id]);
    } finally {
      await s.close();
    }
  }));

test("a ping comment goes out every interval", () =>
  withStream(async ({ base }) => {
    const s = await listen(base, token);
    try {
      await until("two pings", () => (s.state.raw.match(/^: ping$/gm) ?? []).length >= 2);
    } finally {
      await s.close();
    }
  }, { streamPingMs: 30 }));

test("a closed connection is dropped from the feed and stops its ping", () =>
  withStream(async ({ base, feed }) => {
    assert.equal(feed.subscribers, 0);
    const a = await listen(base, token);
    const b = await listen(base, token);
    await until("both subscribed", () => feed.subscribers === 2);
    await a.close();
    await until("one subscriber left", () => feed.subscribers === 1);
    await b.close();
    await until("no subscribers", () => feed.subscribers === 0);
  }, { streamPingMs: 30 }));

test("stopping the feed ends every stream, so a restart isn't held up by its readers", { timeout: 5000 }, () =>
  withStream(async ({ base, feed }) => {
    const res = await fetch(`${base}/api/stream`, { headers: { authorization: `Bearer ${token}` } });
    await until("subscribed", () => feed.subscribers === 1);
    await feed.stop();
    assert.match(await res.text(), /^: connected/);
    assert.equal(feed.subscribers, 0);
  }));

test("a memory with the longest title and the most tags still goes out, title shortened", () =>
  withStream(async ({ base }) => {
    const s = await listen(base, token);
    try {
      const title = "T".repeat(200);
      const tags = Array.from({ length: 20 }, (_, i) => `${String(i).padStart(2, "0")}${"g".repeat(48)}`);
      const m = await remember(base, token, { title, tags });
      await until("the event", () => s.events().length > 0);
      const [e] = s.events();
      assert.equal(e!.id, m.id);
      assert.deepEqual(e!.tags, tags);
      assert.ok(e!.title.length < title.length && title.startsWith(e!.title), `title is ${e!.title.length} long`);
      assert.ok(Buffer.byteLength(JSON.stringify(e)) < 8000);
    } finally {
      await s.close();
    }
  }));

test("the feed listens again after its connection is dropped", () =>
  withStream(async ({ base }) => {
    const s = await listen(base, token);
    const admin = new pg.Client({ connectionString: ownerUrl });
    await admin.connect();
    try {
      const { rowCount } = await admin.query("select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'openbrain-feed-test'");
      assert.equal(rowCount, 1);
      // Inserts while the feed is down may be missed; once it is back, new ones arrive.
      for (let i = 0; s.events().length === 0; i++) {
        assert.ok(i < 50, "no event after the feed was dropped");
        await remember(base, token, { title: `after drop ${i}` });
        await pause(100);
      }
      assert.match(warnings.join("\n"), /listening again/);
    } finally {
      await admin.end();
      await s.close();
    }
  }, { connectionString: `${appUrl}?application_name=openbrain-feed-test` }));
