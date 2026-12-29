import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Accounts, type Open } from "../src/accounts.ts";
import { createHandler } from "../src/http.ts";
import { agent, appUrl, apps, firstName, ownerUrl, token, withServer, withTx } from "./helpers.ts";

// An app account is a developer's key. It creates end users, and acts for one of them per request, named in
// X-End-User. An end user's memories are its own: no other end user, no person, and not the app itself can read them.
const as = (key: string, endUser?: string) => (base: string, path: string, init: RequestInit = {}) =>
  fetch(base + path, {
    ...init,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...(endUser ? { "x-end-user": endUser } : {}), ...init.headers },
  });
const app = as(apps.first.token), person = as(token);
const alice = as(apps.first.token, "alice"), bob = as(apps.first.token, "bob");
const note = (title: string, extra: object = {}) => ({ method: "POST", body: JSON.stringify({ title, content: `${title}.`, kind: "fact", source: "test", ...extra }) });
const create = (base: string, id: string, key = apps.first.token) => as(key)(base, "/api/end-users", { method: "POST", body: JSON.stringify({ id }) });

async function mcp(base: string, key: string, endUser: string) {
  const client = new Client({ name: "test", version: "0" });
  const headers = { authorization: `Bearer ${key}`, "x-end-user": endUser };
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { isError: r.isError ?? false, data: r.structuredContent, text: r.content[0].text as string };
  };
  return { client, call };
}

test("an app key creates end users, again without error, and lists them a page at a time", () =>
  withServer(async ({ base }) => {
    const made = await create(base, "alice");
    assert.equal(made.status, 201);
    const first = await made.json();
    assert.equal(first.id, "alice");
    assert.match(first.account, /^eu-\d+$/);
    assert.equal(first.disabled, false);

    const again = await create(base, "alice");
    assert.equal(again.status, 200, "creating an end user that exists is not an error");
    assert.equal((await again.json()).account, first.account);

    for (const id of ["bob", "auth0|5f3c", "carol@example.test"]) assert.equal((await create(base, id)).status, 201);
    const page = await (await app(base, "/api/end-users?limit=2")).json();
    assert.deepEqual(page.endUsers.map((u: { id: string }) => u.id), ["alice", "auth0|5f3c"]);
    const rest = await (await app(base, `/api/end-users?limit=2&after=${encodeURIComponent(page.next)}`)).json();
    assert.deepEqual(rest.endUsers.map((u: { id: string }) => u.id), ["bob", "carol@example.test"]);
    const last = await (await app(base, `/api/end-users?limit=2&after=${encodeURIComponent(rest.next)}`)).json();
    assert.deepEqual(last, { endUsers: [], next: null });

    for (const id of ["", "has space", "x".repeat(129), "tab\there"]) assert.equal((await create(base, id)).status, 400, JSON.stringify(id));
    assert.equal((await app(base, "/api/end-users", { method: "POST", body: "{}" })).status, 400);
  }));

test("only an app key, acting for no end user, manages end users", () =>
  withServer(async ({ base }) => {
    assert.equal((await create(base, "alice")).status, 201);
    assert.equal((await create(base, "mallory", token)).status, 403, "a person");
    assert.equal((await create(base, "mallory", agent.token)).status, 403, "an agent");
    assert.equal((await person(base, "/api/end-users")).status, 403);
    assert.equal((await alice(base, "/api/end-users")).status, 403, "an app key acting for an end user");
    assert.equal((await alice(base, "/api/end-users/alice/disable", { method: "POST" })).status, 403);
    assert.equal((await fetch(`${base}/api/end-users`)).status, 401);
  }));

test("an end user's memories are hidden from every other end user, through REST", () =>
  withServer(async ({ base }) => {
    await create(base, "alice");
    await create(base, "bob");
    const res = await alice(base, "/api/memories", note("Alice's diagnosis is private"));
    assert.equal(res.status, 201);
    const m = await res.json();

    assert.equal((await bob(base, `/api/memories/${m.id}`)).status, 404);
    assert.equal((await bob(base, `/api/memories/${m.id}/history`)).status, 404);
    assert.deepEqual(await (await bob(base, "/api/memories?q=diagnosis")).json(), []);
    assert.deepEqual(await (await bob(base, "/api/memories")).json(), []);
    assert.equal((await bob(base, `/api/memories/${m.id}/supersede`, note("Hijacked"))).status, 404);
    assert.equal((await bob(base, `/api/memories/${m.id}/retract`, { method: "POST", body: JSON.stringify({ reason: "no", source: "test" }) })).status, 404);
    assert.deepEqual((await (await bob(base, "/api/facets")).json()).kinds, []);

    assert.equal((await (await alice(base, `/api/memories/${m.id}`)).json()).id, m.id);
    assert.deepEqual((await (await alice(base, "/api/memories?q=diagnosis")).json()).map((x: { id: string }) => x.id), [m.id]);
    const next = await alice(base, `/api/memories/${m.id}/supersede`, note("Alice's diagnosis was revised"));
    assert.equal(next.status, 201);
    assert.equal((await next.json()).space, m.space, "a new version stays in the end user's space");
  }));

test("an end user's memories are hidden from every other end user, through MCP", () =>
  withServer(async ({ base }) => {
    await create(base, "alice");
    await create(base, "bob");
    const a = await mcp(base, apps.first.token, "alice");
    const b = await mcp(base, apps.first.token, "bob");
    try {
      const names = (await a.client.listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(names, ["get_memory", "get_memory_history", "retract_memory", "save_memory", "search_memories", "supersede_memory"], "no household task filing");

      const m = (await a.call("save_memory", { title: "Alice's allergy", content: "Penicillin.", kind: "fact", source: "test" })).data;
      assert.deepEqual((await a.call("search_memories", { query: "allergy penicillin" })).data.memories.map((x: { id: string }) => x.id), [m.id]);

      assert.deepEqual((await b.call("search_memories", { query: "allergy penicillin" })).data.memories, []);
      assert.deepEqual((await b.call("search_memories", {})).data.memories, []);
      assert.equal((await b.call("get_memory", { id: m.id })).isError, true);
      assert.equal((await b.call("get_memory_history", { id: m.id })).isError, true);
      assert.equal((await b.call("supersede_memory", { id: m.id, title: "Hijacked", content: "x", kind: "fact", source: "test" })).isError, true);
      assert.equal((await b.call("retract_memory", { id: m.id, reason: "no", source: "test" })).isError, true);
    } finally {
      await a.client.close();
      await b.client.close();
    }
  }));

test("an end user sees no person's or household memories, and writes only to its own space", () =>
  withServer(async ({ base }) => {
    await create(base, "alice");
    const bobsAccount = (await (await create(base, "bob")).json()).account;
    const mine = await (await person(base, "/api/memories", note("The owner's private plan"))).json();
    const shared = await (await person(base, "/api/memories", note("The household plan", { space: "household" }))).json();

    assert.equal((await alice(base, `/api/memories/${mine.id}`)).status, 404);
    assert.equal((await alice(base, `/api/memories/${shared.id}`)).status, 404);
    assert.deepEqual(await (await alice(base, "/api/memories?q=plan")).json(), []);

    for (const space of ["household", firstName, bobsAccount]) {
      assert.equal((await alice(base, "/api/memories", note("Somewhere else", { space }))).status, 400, space);
    }
    const own = await (await alice(base, "/api/memories", note("Alice's own plan"))).json();
    assert.equal((await person(base, `/api/memories/${own.id}`)).status, 404, "people don't see end users' memories");
    assert.deepEqual(await (await person(base, "/api/memories?q=alice")).json(), []);
  }));

test("an app key reaches memories only as one of its end users", () =>
  withServer(async ({ base }) => {
    assert.equal((await app(base, "/api/memories")).status, 400);
    assert.match((await (await app(base, "/api/memories", note("The app's own"))).json()).error, /X-End-User/);
    const res = await app(base, "/mcp", { method: "POST", headers: { accept: "application/json, text/event-stream" }, body: "{}" });
    assert.equal(res.status, 400);
    assert.deepEqual(await (await app(base, "/api/whoami")).json(), { account: apps.first.name, app: apps.first.name, client: apps.first.client });

    const { account } = await (await create(base, "alice")).json();
    assert.deepEqual(await (await alice(base, "/api/whoami")).json(), { account, app: apps.first.name, endUser: "alice", client: apps.first.client });
  }));

test("an end user must exist, belong to the key's app and be enabled", () =>
  withServer(async ({ base }) => {
    assert.equal((await alice(base, "/api/memories")).status, 403, "not created yet");
    await create(base, "alice");
    const m = await (await alice(base, "/api/memories", note("Alice's note"))).json();

    // Another app's end user with the same id is someone else.
    assert.equal((await create(base, "alice", apps.second.token)).status, 201);
    const otherAlice = as(apps.second.token, "alice");
    assert.equal((await otherAlice(base, `/api/memories/${m.id}`)).status, 404);
    assert.deepEqual(await (await otherAlice(base, "/api/memories?q=note")).json(), []);
    assert.equal((await as(apps.second.token, "bob")(base, "/api/memories")).status, 403, "the other app can't use this app's end users");

    const disabled = await app(base, "/api/end-users/alice/disable", { method: "POST" });
    assert.equal(disabled.status, 200);
    assert.equal((await disabled.json()).disabled, true);
    assert.equal((await alice(base, "/api/memories")).status, 403);
    assert.equal((await alice(base, "/mcp", { method: "POST", body: "{}" })).status, 403);
    assert.equal((await (await app(base, "/api/end-users")).json()).endUsers[0].disabled, true);
    assert.equal((await create(base, "alice")).status, 200);
    assert.equal((await alice(base, "/api/memories")).status, 403, "creating it again doesn't enable it");

    assert.equal((await app(base, "/api/end-users/alice/enable", { method: "POST" })).status, 200);
    assert.equal((await (await alice(base, `/api/memories/${m.id}`)).json()).id, m.id, "enabled again, with its memories");
    assert.equal((await app(base, "/api/end-users/nobody/disable", { method: "POST" })).status, 404);

    assert.equal((await as(token, "alice")(base, "/api/memories")).status, 403, "only an app key acts for an end user");
    assert.equal((await as(apps.first.token, "has space")(base, "/api/memories")).status, 400);
  }));

const viewAs = (db: pg.Client, id: number) => db.query("select set_config('openbrain.viewer', $1, true)", [String(id)]);
const remember = async (db: pg.Client, title: string, owner?: number) =>
  (await db.query(`insert into memory (title, content, kind, source, owner) values ($1, 'content', 'fact', 'test', coalesce($2::bigint, viewer())) returning id`, [title, owner ?? null])).rows[0].id as string;
// A statement Postgres refuses aborts the transaction, so each is tried behind a savepoint.
const refuses = async (db: pg.Client, run: () => Promise<unknown>, pattern: RegExp) => {
  await db.query("savepoint refused");
  try {
    await assert.rejects(run(), pattern);
  } finally {
    await db.query("rollback to savepoint refused");
  }
};
const sees = async (db: pg.Client, id: string) => (await db.query(`select count(*)::int as n from memory where id = $1`, [id])).rows[0].n === 1;

test("row-level security keeps an end user to its own memories, whatever the app does", () =>
  withTx(appUrl, async (db) => {
    const shared = await remember(db, "Household note", 2);
    await viewAs(db, apps.first.id);
    const made = async (id: string) => Number((await db.query(`select account_id from create_end_user($1)`, [id])).rows[0].account_id);
    const a = await made("alice"), b = await made("bob");

    await viewAs(db, a);
    const m = await remember(db, "Alice's note");
    assert.equal(await sees(db, m), true);
    assert.equal(await sees(db, shared), false, "no household");
    await refuses(db, () => remember(db, "Into the household", 2), /row-level security/);
    await refuses(db, () => remember(db, "Into bob's space", b), /row-level security/);

    await viewAs(db, b);
    assert.equal(await sees(db, m), false);
    await viewAs(db, apps.first.id);
    assert.equal(await sees(db, m), false, "not even the app that made it");
    await viewAs(db, 1);
    assert.equal(await sees(db, m), false, "nor a person");
    await refuses(db, () => db.query(`select create_end_user('mallory')`), /only an app/);
    await refuses(db, () => db.query(`insert into account (name, kind) values ('mallory', 'end_user')`), /permission denied/);
  }));

test("end users whose memories wait for a vector are found without looking at each end user", () =>
  withTx(appUrl, async (db) => {
    await viewAs(db, apps.first.id);
    const a = Number((await db.query(`select account_id from create_end_user('alice')`)).rows[0].account_id);
    const b = Number((await db.query(`select account_id from create_end_user('bob')`)).rows[0].account_id);
    await viewAs(db, a);
    const m = await remember(db, "Alice's note");
    const accounts = new Accounts(db);
    const waiting = await accounts.endUsersToEmbed("test", null);
    assert.ok(waiting.includes(a));
    assert.ok(!waiting.includes(b));
    await db.query(`insert into memory_embedding (memory_id, model, embedding) values ($1, 'test', '[1,0,0]')`, [m]);
    assert.ok(!(await accounts.endUsersToEmbed("test", null)).includes(a));
    assert.ok((await accounts.endUsersToEmbed("other-model", null)).includes(a));
    assert.ok(!(await accounts.endUsersToEmbed("other-model", new Date(Date.now() + 60_000))).includes(a));
  }));

test("creating or disabling an end user is answered only once it is committed, so the next request already sees it", () =>
  withTx(appUrl, async (db) => {
    const events: string[] = [];
    // A request's transaction that takes a while to commit, and says when it has.
    const open: Open = async (viewer, run) => {
      await db.query("savepoint request");
      await viewAs(db, viewer);
      try {
        const result = await run(db);
        await new Promise((r) => setTimeout(r, 50));
        await db.query("release savepoint request");
        events.push("committed");
        return result;
      } catch (e) {
        await db.query("rollback to savepoint request");
        throw e;
      }
    };
    const server = createServer(createHandler({ accounts: new Accounts(db), open }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      assert.equal((await create(base, "alice")).status, 201);
      events.push("answered");
      assert.equal((await app(base, "/api/end-users/alice/disable", { method: "POST" })).status, 200);
      events.push("answered");
      assert.deepEqual(events, ["committed", "answered", "committed", "answered"]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }));

// What a person's privacy rights need: an app can hand over, and erase, everything one of its end users stored.
const idOf = async (db: pg.Client, account: string) => Number((await db.query(`select id from account where name = $1`, [account])).rows[0]?.id);
const heldBy = async (db: pg.Client, id: number) => {
  await viewAs(db, id);
  const count = async (sql: string) => (await db.query(sql)).rows[0].n as number;
  return {
    memories: await count(`select count(*)::int as n from memory where owner = viewer()`),
    vectors: await count(`select count(*)::int as n from memory_embedding`),
    events: await count(`select count(*)::int as n from event`),
  };
};

test("an app looks up and exports one of its end users: every version, retraction and event, and no one else's", () =>
  withServer(async ({ base }) => {
    const { account } = await (await create(base, "alice")).json();
    await create(base, "bob");
    const first = await (await alice(base, "/api/memories", note("Alice's address"))).json();
    const second = await (await alice(base, `/api/memories/${first.id}/supersede`, note("Alice's new address"))).json();
    const other = await (await alice(base, "/api/memories", note("Alice's mistake"))).json();
    await alice(base, `/api/memories/${other.id}/retract`, { method: "POST", body: JSON.stringify({ reason: "wrong", source: "test" }) });
    await alice(base, "/api/memories?q=address");
    const bobs = await (await bob(base, "/api/memories", note("Bob's address"))).json();

    assert.deepEqual(await (await app(base, "/api/end-users/alice")).json(), { ...(await (await create(base, "alice")).json()) });
    const res = await app(base, "/api/end-users/alice/export");
    assert.equal(res.status, 200);
    const exported = await res.json();
    assert.equal(exported.endUser.id, "alice");
    assert.equal(exported.endUser.account, account);
    assert.deepEqual(exported.memories.map((m: { title: string }) => m.title), ["Alice's address", "Alice's new address", "Alice's mistake", "Retracted: Alice's mistake"]);
    assert.equal(exported.memories[1].supersedes, first.id);
    assert.equal(exported.memories[1].id, second.id);
    assert.equal(exported.memories[0].content, "Alice's address.");
    assert.ok(exported.events.some((e: { name: string; detail: { query?: string } }) => e.name === "search_memories" && e.detail.query === "address"));
    assert.ok(!JSON.stringify(exported).includes(bobs.id), "nothing of bob's");

    assert.equal((await app(base, "/api/end-users/nobody/export")).status, 404);
    assert.equal((await app(base, "/api/end-users/nobody")).status, 404);
    assert.equal((await as(apps.second.token)(base, "/api/end-users/alice/export")).status, 404, "another app's key");
    await create(base, "alice", apps.second.token);
    const theirs = await (await as(apps.second.token)(base, "/api/end-users/alice/export")).json();
    assert.deepEqual(theirs.memories, [], "another app's alice is someone else");
    assert.equal((await person(base, "/api/end-users/alice/export")).status, 403);
    assert.equal((await alice(base, "/api/end-users/alice/export")).status, 403, "an app key acting for an end user");
  }));

test("erasing an end user removes every version, its vectors, its events and its account, and nothing of anyone else's", () =>
  withServer(async ({ base, db }) => {
    const { account } = await (await create(base, "alice")).json();
    await create(base, "bob");
    const m = await (await alice(base, "/api/memories", note("Alice's diagnosis"))).json();
    await alice(base, `/api/memories/${m.id}/supersede`, note("Alice's revised diagnosis"));
    await alice(base, "/api/memories?q=diagnosis");
    const id = await idOf(db, account);
    await viewAs(db, id);
    await db.query(`insert into memory_embedding (memory_id, model, embedding) values ($1, 'test', '[1,0,0]')`, [m.id]);
    const bobs = await (await bob(base, "/api/memories", note("Bob's note"))).json();
    const mine = await (await person(base, "/api/memories", note("The owner's note"))).json();
    assert.deepEqual(await heldBy(db, id), { memories: 2, vectors: 1, events: 3 }, "remember, supersede and search are logged");

    assert.equal((await as(apps.second.token)(base, "/api/end-users/alice", { method: "DELETE" })).status, 404, "another app's key");
    assert.equal((await person(base, "/api/end-users/alice", { method: "DELETE" })).status, 403);
    assert.equal((await alice(base, "/api/end-users/alice", { method: "DELETE" })).status, 403);
    const erased = await app(base, "/api/end-users/alice", { method: "DELETE" });
    assert.equal(erased.status, 200);
    assert.deepEqual(await erased.json(), { id: "alice", account, erased: true });

    assert.deepEqual(await heldBy(db, id), { memories: 0, vectors: 0, events: 0 });
    assert.ok(Number.isNaN(await idOf(db, account)), "the account is gone");
    assert.equal((await app(base, "/api/end-users/alice", { method: "DELETE" })).status, 404);
    assert.equal((await app(base, "/api/end-users/alice")).status, 404);
    assert.equal((await alice(base, "/api/memories")).status, 403);
    assert.equal((await (await bob(base, `/api/memories/${bobs.id}`)).json()).id, bobs.id);
    assert.equal((await (await person(base, `/api/memories/${mine.id}`)).json()).id, mine.id);

    const again = await (await create(base, "alice")).json();
    assert.notEqual(again.account, account, "an id used again is a new account, never the erased one");
    assert.deepEqual((await (await app(base, "/api/end-users/alice/export")).json()).memories, []);
  }));

test("only erase_end_user deletes memories, and only the asking app's end user's", () =>
  withTx(appUrl, async (db) => {
    await viewAs(db, apps.first.id);
    const a = Number((await db.query(`select account_id from create_end_user('alice')`)).rows[0].account_id);
    await viewAs(db, a);
    const m = await remember(db, "Alice's note");
    await viewAs(db, apps.second.id);
    assert.equal((await db.query(`select erase_end_user('alice') as name`)).rows[0].name, null, "another app has no alice");
    await viewAs(db, 1);
    assert.equal((await db.query(`select erase_end_user('alice') as name`)).rows[0].name, null, "a person has no end users");
    assert.equal((await db.query(`select export_end_user('alice') as data`)).rows[0].data, null);
    await viewAs(db, a);
    await db.query("select set_config('openbrain.erasing', $1, true)", [String(a)]);
    await refuses(db, () => db.query(`delete from memory where id = $1`, [m]), /permission denied/);
    assert.equal(await sees(db, m), true);
  }));

test("the database refuses to delete a memory outside an erasure, even for its owner", () =>
  withTx(ownerUrl, async (db) => {
    const { rows: [m] } = await db.query(`insert into memory (title, content, kind, source, owner) values ('t', 'c', 'fact', 'test', 1) returning id`);
    await refuses(db, () => db.query(`delete from memory where id = $1`, [m.id]), /immutable/);
    await db.query("select set_config('openbrain.erasing', '2', true)");
    await refuses(db, () => db.query(`delete from memory where id = $1`, [m.id]), /immutable/);
    await refuses(db, () => db.query(`truncate memory cascade`), /immutable/);
  }));
