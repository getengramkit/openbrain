import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import { Accounts, poolOpen } from "../src/accounts.ts";
import type { Embedder } from "../src/embeddings.ts";
import { createHandler } from "../src/http.ts";

// These tests need no database: the pool below stands in for Postgres, so what they check is when the
// server holds a connection, not what the queries return.

// pg.Pool's connection limit and wait, over a database that signs in one person and holds no memories.
class FakePool {
  max: number;
  checkedOut = 0;
  transactions = 0;
  // Set to hold every memory query until it resolves, so a test can stop a tool call part-way.
  memoryQueries: Promise<void> | undefined;
  queryStarted = Promise.withResolvers<void>();
  constructor(max: number) {
    this.max = max;
  }

  async connect() {
    const deadline = Date.now() + 500;
    while (this.checkedOut >= this.max) {
      if (Date.now() > deadline) throw new Error("timeout exceeded when trying to connect");
      await sleep(5);
    }
    this.checkedOut++;
    return { query: (sql: string) => this.run(sql), release: () => void this.checkedOut-- };
  }

  async query(sql: string) {
    const client = await this.connect();
    try {
      return await client.query(sql);
    } finally {
      client.release();
    }
  }

  private async run(sql: string) {
    if (sql === "begin") this.transactions++;
    if (sql.includes("from account where token_hash")) return { rows: [{ id: 1, name: "owner", kind: "person", client: null }] };
    if (this.memoryQueries && sql.includes("from memory m")) {
      this.queryStarted.resolve();
      await this.memoryQueries;
    }
    return { rows: [], command: sql.toUpperCase() };
  }
}

const until = async (what: string, done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await sleep(10);
  assert.ok(done(), `timed out waiting for ${what}`);
};

async function serve(pool: FakePool, embedder?: Embedder) {
  const server = createServer(
    createHandler({ accounts: new Accounts(pool), open: poolOpen(pool as unknown as pg.Pool), storeOptions: { embedder } }),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) };
}

const callTool = (base: string, name: string, args: object, signal?: AbortSignal) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    signal,
    headers: { authorization: "Bearer any", "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });

test("an MCP search holds no connection while its query embeds, and releases the one it then uses after the client left", async () => {
  const pool = new FakePool(1);
  const embedding = Promise.withResolvers<void>();
  const embedStarted = Promise.withResolvers<void>();
  const embedder: Embedder = {
    model: "fake",
    embed: async (texts) => {
      embedStarted.resolve();
      await embedding.promise;
      return texts.map(() => [1, 0, 0]);
    },
  };
  const { base, close } = await serve(pool, embedder);
  try {
    const gone = new AbortController();
    const request = callTool(base, "search_memories", { query: "anything" }, gone.signal).catch(() => {});
    await embedStarted.promise;
    assert.equal(pool.checkedOut, 0, "the embed call must not hold a pooled connection");

    gone.abort();
    await request;
    embedding.resolve();
    await until("the search to run its query", () => pool.transactions === 1);
    await until("the connection to be released", () => pool.checkedOut === 0);

    // With a pool of one, a leaked connection would starve this request.
    const next = await callTool(base, "search_memories", {});
    assert.equal(next.status, 200);
    assert.equal(pool.checkedOut, 0);
  } finally {
    embedding.resolve();
    await close();
  }
});

test("a connection is released when the client leaves while a tool's query is still running", async () => {
  const pool = new FakePool(1);
  const finish = Promise.withResolvers<void>();
  pool.memoryQueries = finish.promise;
  const { base, close } = await serve(pool);
  try {
    const gone = new AbortController();
    const request = callTool(base, "search_memories", {}, gone.signal).catch(() => {});
    await pool.queryStarted.promise;
    assert.equal(pool.checkedOut, 1);

    gone.abort();
    await request;
    finish.resolve();
    await until("the connection to be released", () => pool.checkedOut === 0);

    assert.equal((await callTool(base, "search_memories", {})).status, 200);
  } finally {
    finish.resolve();
    await close();
  }
});

test("each tool call in a request gets its own transaction", async () => {
  const pool = new FakePool(1);
  const { base, close } = await serve(pool);
  try {
    const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "search_memories", arguments: {} } });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer any", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify([call(1), call(2)]),
    });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as unknown[]).length, 2);
    assert.equal(pool.transactions, 2);
    assert.equal(pool.checkedOut, 0);
  } finally {
    await close();
  }
});

test("/mcp answers anything but POST with 405, before opening a stream", async () => {
  const pool = new FakePool(1);
  const { base, close } = await serve(pool);
  try {
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`${base}/mcp`, { method, headers: { authorization: "Bearer any", accept: "text/event-stream" } });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get("allow"), "POST");
    }
    assert.equal(pool.checkedOut, 0);
  } finally {
    await close();
  }
});
