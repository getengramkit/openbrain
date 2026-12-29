import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { embedQuery } from "../src/memory.ts";
import { errorFields, routeOf } from "../src/log.ts";
import { fake, login, ownerUrl, token, withServer } from "./helpers.ts";

// Everything written to stdout and stderr while fn runs, still passed through so the test's own output is kept.
async function captured(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const tee = (write: typeof out) => ((chunk: unknown, ...rest: unknown[]) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof out;
  process.stdout.write = tee(out);
  process.stderr.write = tee(err);
  try {
    await fn();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return chunks.join("");
}

// A table check the test adds for its own run: a memory whose content holds trip is refused by the database itself, as a
// constraint the app doesn't check first would be, so the error carries Postgres's "Failing row contains (...)" detail.
async function withTrippingConstraint(trip: string, fn: () => Promise<void>) {
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  const name = `log_test_${randomUUID().replaceAll("-", "")}`;
  await owner.query(`alter table memory add constraint ${name} check (strpos(content, '${trip}') = 0) not valid`);
  try {
    await fn();
  } finally {
    await owner.query(`alter table memory drop constraint ${name}`);
    await owner.end();
  }
}

test("no request, success or failure, puts what was stored or searched for into stdout or stderr", async () => {
  const canary = `canary-${randomUUID()}`;
  const trip = `trip${randomUUID().slice(0, 8)}`;
  const api = (base: string, path: string, init: RequestInit = {}) =>
    fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers } });
  const memory = { title: `Title ${canary}`, content: `Content ${canary}`, kind: "note", tags: [canary.slice(0, 40)], source: "test" };
  const statuses: Record<string, number> = {};

  const output = await captured(() => withTrippingConstraint(trip, () => withServer(async ({ base }) => {
    const created = await api(base, "/api/memories", { method: "POST", body: JSON.stringify(memory) });
    statuses.remember = created.status;
    const m = await created.json();
    statuses.search = (await api(base, `/api/memories?q=${canary}`)).status;
    statuses.get = (await api(base, `/api/memories/${m.id}`)).status;
    statuses.supersede = (await api(base, `/api/memories/${m.id}/supersede`, { method: "POST", body: JSON.stringify({ ...memory, content: `Again ${canary}` }) })).status;
    statuses.jot = (await api(base, "/api/jot", { method: "POST", body: JSON.stringify({ text: `jot ${canary}` }) })).status;
    statuses.events = (await api(base, "/api/events", { method: "POST", body: JSON.stringify([{ kind: "note", name: canary, source: "test", detail: { q: canary } }]) })).status;
    // Failures: bad input, a secret, a memory id that isn't one, and a row the database refuses.
    statuses.invalid = (await api(base, "/api/memories", { method: "POST", body: JSON.stringify({ ...memory, kind: `Bad ${canary}` }) })).status;
    statuses.secret = (await api(base, "/api/memories", { method: "POST", body: JSON.stringify({ ...memory, content: `${canary} ${fake.githubToken()}` }) })).status;
    statuses.badId = (await api(base, `/api/memories/${canary}/history`)).status;
    statuses.refusedRow = (await api(base, "/api/memories", { method: "POST", body: JSON.stringify({ ...memory, content: `${canary} ${trip}` }) })).status;
    statuses.badJson = (await api(base, "/api/memories", { method: "POST", body: `{"title": "${canary}"` })).status;

    const client = new Client({ name: "log-test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    try {
      await client.callTool({ name: "save_memory", arguments: { ...memory, title: `MCP ${canary}` } });
      await client.callTool({ name: "search_memories", arguments: { query: canary } });
      const refused = await client.callTool({ name: "save_memory", arguments: { ...memory, content: `${canary} ${trip}` } }).catch((e) => ({ isError: true, thrown: e }));
      statuses.mcpRefusedRow = (refused as { isError?: boolean }).isError ? 500 : 200;
    } finally {
      await client.close();
    }

    const cookie = await login(base);
    const form = (path: string, body: Record<string, string>) =>
      fetch(base + path, { method: "POST", redirect: "manual", headers: { cookie, origin: base, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
    statuses.dashboardRemember = (await form("/memories", { content: `Dashboard ${canary}` })).status;
    statuses.dashboardRefused = (await form("/memories", { content: `Dashboard ${canary} ${trip}` })).status;
    statuses.dashboardSearch = (await fetch(`${base}/?q=${canary}`, { headers: { cookie } })).status;
  })));

  assert.deepEqual(statuses, {
    remember: 201, search: 200, get: 200, supersede: 201, jot: 201, events: 201,
    invalid: 400, secret: 422, badId: 400, refusedRow: 500, badJson: 400, mcpRefusedRow: 500,
    dashboardRemember: 303, dashboardRefused: 500, dashboardSearch: 200,
  });
  assert.ok(!output.includes(canary), `stdout or stderr holds the canary:\n${output.split("\n").filter((l) => l.includes(canary)).join("\n")}`);
  // The failure was logged, by class and SQLSTATE: the database refused the row (23514).
  assert.match(output, /"event":"request failed".*"route":"POST \/api\/memories".*"status":500.*"error":"DatabaseError","code":"23514"/);
});

test("a failed search by meaning names the embedder's error by class and code, not its message", async () => {
  const canary = `canary-${randomUUID()}`;
  const broken = { model: "fake", embed: async () => Promise.reject(Object.assign(new Error(`ollama 500: could not embed "${canary}"`), { code: "http_500" })) };
  const output = await captured(async () => {
    assert.equal(await embedQuery({ embedder: broken }, canary), null);
  });
  assert.ok(!output.includes(canary), output);
  assert.match(output, /search by meaning unavailable, using keywords only: Error http_500/);
});

test("an error nothing caught stops the process with its class and code on stderr, not its message or detail", () => {
  const canary = `canary-${randomUUID()}`;
  for (const thrown of [
    `throw Object.assign(new Error("${canary}"), { code: "23514", detail: "Failing row contains (${canary})" });`,
    `Promise.reject(Object.assign(new Error("${canary}"), { code: "23514", detail: "Failing row contains (${canary})" }));`,
  ]) {
    const run = spawnSync(process.execPath, ["--input-type=module"], {
      input: `import { exitOnUncaught } from "${new URL("../src/log.ts", import.meta.url).href}"; exitOnUncaught(); ${thrown}`,
      encoding: "utf8",
    });
    assert.equal(run.status, 1);
    assert.ok(!(run.stdout + run.stderr).includes(canary), run.stderr);
    assert.match(run.stderr, /"level":"error","event":"(uncaught exception|unhandled rejection)","error":"Error","code":"23514"/);
  }
});

test("an error's log fields are its class and code only; a route's are its fixed words", () => {
  const e = Object.assign(new pg.DatabaseError("new row violates check constraint", 1, "error"), { code: "23514", detail: "Failing row contains (secret)" });
  assert.deepEqual(errorFields(e), { error: "DatabaseError", code: "23514" });
  assert.deepEqual(errorFields(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })), { error: "TypeError", code: "ECONNREFUSED" });
  assert.deepEqual(errorFields(Object.assign(new Error("x"), { code: "has spaces in it" })), { error: "Error" });
  assert.deepEqual(errorFields("thrown text"), { error: "string" });
  assert.equal(routeOf("GET", "/api/spaces/household/members/alice@example.com"), "GET /api/spaces/:param/members/:param");
  assert.equal(routeOf("BOGUS method", "/m/123"), "OTHER /m/:param");
  assert.equal(routeOf("GET", "/api/documents/sections/01890000-0000-7000-8000-000000000000"), "GET /api/documents/sections/:param");
});
