import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { appUrl, apps, clientToken, ownerUrl, webuiToken } from "./helpers.ts";

// Runs src/stdio.ts as an MCP client would start it, with only these settings.
async function withStdio(settings: Record<string, string>, fn: (client: Client) => Promise<void>) {
  const client = new Client({ name: "stdio-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["src/stdio.ts"], env: { ...getDefaultEnvironment(), ...settings } }));
  try {
    await fn(client);
  } finally {
    await client.close();
  }
}
const textOf = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;

test("over stdio the tools are listed before any database is reached", { timeout: 20_000 }, () =>
  withStdio({ DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", OPENBRAIN_TOKEN: "unused" }, async (client) => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["get_memory", "list_spaces", "memory_history", "remember", "retract", "search_memories", "supersede"]);
    assert.match(client.getInstructions() ?? "", /OpenBrain/);
  }));

test("over stdio a call acts as the token's person, and is counted in the metrics", { timeout: 20_000 }, async () => {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  // The call commits its usage event, which other tests would count.
  const takeEvents = () => db.query("delete from event where source = $1 and name = 'list_spaces'", [clientToken.client]);
  try {
    await takeEvents();
    await withStdio({ DATABASE_URL: appUrl, OPENBRAIN_TOKEN: clientToken.token }, async (client) => {
      const { structuredContent } = await client.callTool({ name: "list_spaces", arguments: {} });
      assert.equal((structuredContent as { spaces: { name: string }[] }).spaces[0]!.name, "owner");
    });
    assert.equal((await takeEvents()).rowCount, 1);
  } finally {
    await db.end();
  }
});

test("over stdio a token no account has, an app's key or Open WebUI's token reaches nothing", { timeout: 20_000 }, async () => {
  for (const [token, why] of [["not-a-token", /no account/], [apps.first.token, /app's key/], [webuiToken, /Open WebUI/]] as const)
    await withStdio({ DATABASE_URL: appUrl, OPENBRAIN_TOKEN: token }, async (client) => {
      const answer = await client.callTool({ name: "search_memories", arguments: {} });
      assert.equal(answer.isError, true);
      assert.match(textOf(answer), why);
    });
});

test("over stdio every answer is delivered to a client that closes stdin and reads late", { timeout: 20_000 }, async () => {
  await Promise.all(Array.from({ length: 24 }, async (_, n) => {
    // Through a shell's pipe, with answers from under to over what it holds: what isn't handed over at exit is lost.
    const asked = n + 1;
    const requests = [
      { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      ...Array.from({ length: asked }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/list" })),
    ].map((m) => JSON.stringify(m) + "\n").join("");
    const child = spawn("/bin/sh", ["-c", '"$0" src/stdio.ts | (sleep 1; cat)', process.execPath], {
      env: { ...getDefaultEnvironment(), DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", OPENBRAIN_TOKEN: "unused" }, stdio: ["pipe", "pipe", "ignore"],
    });
    child.stdin.end(requests);
    const ids = (await text(child.stdout)).trim().split("\n").map((line) => JSON.parse(line).id);
    assert.deepEqual(ids.sort((a, b) => a - b), Array.from({ length: asked + 1 }, (_, i) => i));
  }));
});
