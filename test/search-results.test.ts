import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Accounts } from "../src/accounts.ts";
import { createHandler } from "../src/http.ts";

// Needs no database: the one below holds one long memory (or whatever it is given) and records the queries it is asked.

const long = "Nightly pg_dump goes to the NAS. ".repeat(40);
const row = {
  id: "0193f5b2-7c4e-7a10-9d3b-2f6c8e1a4b5d",
  created_at: new Date("2026-12-01T10:00:00Z"),
  title: "Backups",
  content: long,
  kind: "decision",
  tags: ["backup"],
  source: "test",
  supersedes: null,
  superseded_by: null,
  metadata: {},
  space: "owner",
};

async function withClient(fn: (client: Client, queries: Array<{ sql: string; params: unknown[] }>) => Promise<void>, memories = [row]) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return { rows: sql.includes("from memory m") ? memories : [] };
    },
  };
  const accounts = new Accounts({ query: async () => ({ rows: [{ id: 1, name: "owner", kind: "person", client: null }] }) });
  const server = createServer(createHandler({ accounts, open: (_viewer, run) => run(db) }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const client = new Client({ name: "test", version: "0" });
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: "Bearer any" } } }));
  try {
    await fn(client, queries);
  } finally {
    await client.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test("search_memories returns a snippet, not the whole memory, and says so", () =>
  withClient(async (client) => {
    const found: any = await client.callTool({ name: "search_memories", arguments: {} });
    const [m] = found.structuredContent.memories;
    assert.deepEqual(Object.keys(m).sort(), ["id", "kind", "snippet", "space", "title", "updated"]);
    assert.equal(m.updated, "2026-12-01T10:00:00.000Z");
    assert.ok(m.snippet.startsWith("Nightly pg_dump goes to the NAS."));
    assert.ok(m.snippet.length <= 241 && m.snippet.endsWith("…"));

    // Text-only clients get one compact line per result, snippet included: id · kind · title — snippet.
    const [header, ...lines] = (found.content[0].text as string).split("\n");
    assert.match(header, /use get_memory/);
    assert.deepEqual(lines, [`${row.id} · decision · Backups — ${m.snippet}`]);

    const tool = (await client.listTools()).tools.find((t) => t.name === "search_memories")!;
    assert.match(tool.description!, /get_memory for full text/);
  }));

test("every tool that takes a memory's id explains it", () =>
  withClient(async (client) => {
    const { tools } = await client.listTools();
    const unexplained = tools.filter((t) => { const id = t.inputSchema.properties?.id as { description?: string } | undefined; return id && !id.description; });
    assert.deepEqual(unexplained.map((t) => t.name), []);
  }));

test("search_memories returns 8 memories by default, or as many as asked for", () =>
  withClient(async (client, queries) => {
    const limitOfLastSearch = () => queries.findLast((q) => q.sql.includes("limit"))!.params[0];
    await client.callTool({ name: "search_memories", arguments: {} });
    assert.equal(limitOfLastSearch(), 8);
    await client.callTool({ name: "search_memories", arguments: { limit: 25 } });
    assert.equal(limitOfLastSearch(), 25);
  }));

test("get_memory still returns the whole text", () =>
  withClient(async (client) => {
    const got: any = await client.callTool({ name: "get_memory", arguments: { id: row.id } });
    assert.equal(got.structuredContent.content, long);
  }));

test("an empty search says nothing was found", () =>
  withClient(async (client) => {
    const found: any = await client.callTool({ name: "search_memories", arguments: { query: "nothing" } });
    assert.deepEqual(found.structuredContent, { memories: [] });
    assert.equal(found.content[0].text, "No memories found.");
  }, []));

test("search_memories says what to weigh before relying on a memory, before its title", () =>
  withClient(async (client) => {
    const found: any = await client.callTool({ name: "search_memories", arguments: {} });
    assert.equal(found.structuredContent.memories[0].qualifiers, "inferred, low confidence");
    assert.match(found.content[0].text, /· decision · \[inferred, low confidence\] Backups — /);
  }, [{ ...row, basis: "inferred", confidence: "low" } as any]));
