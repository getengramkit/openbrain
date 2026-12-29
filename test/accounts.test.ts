import { test } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { Accounts, hashToken } from "../src/accounts.ts";
import { appUrl, clientToken, firstName, other, ownerUrl, token, withTx } from "./helpers.ts";

// Account 1 is the first person and 2 the household (both made by the migration); helpers.ts commits
// a second person. Their memories roll back with each test.
const FIRST = 1, HOUSEHOLD = 2, OTHER = other.id;

const as = (db: pg.Client, id: number | "") => db.query("select set_config('openbrain.viewer', $1, true)", [String(id)]);

async function remember(db: pg.Client, title: string, opts: { owner?: number; supersedes?: string } = {}) {
  const { rows } = await db.query(
    `insert into memory (title, content, kind, source, owner, supersedes)
     values ($1, 'content', 'fact', 'test', coalesce($2::bigint, viewer()), $3) returning id, owner`,
    [title, opts.owner ?? null, opts.supersedes ?? null],
  );
  // owner is a bigint, which pg reads as text.
  return { id: rows[0].id as string, owner: Number(rows[0].owner) };
}

const visible = async (db: pg.Client, table: string, id: string) =>
  (await db.query(`select count(*)::int as n from ${table} where id = $1`, [id])).rows[0].n as number;

test("a memory belongs to whoever writes it, and no one else can read it", () =>
  withTx(appUrl, async (db) => {
    await as(db, FIRST);
    const m = await remember(db, "First person's note");
    assert.equal(m.owner, FIRST);
    assert.equal(await visible(db, "current_memory", m.id), 1);

    await as(db, OTHER);
    assert.equal(await visible(db, "memory", m.id), 0);
    assert.equal(await visible(db, "current_memory", m.id), 0);
  }));

test("household memories are read and written by every person", () =>
  withTx(appUrl, async (db) => {
    await as(db, FIRST);
    const shared = await remember(db, "The grow chops on the 13th", { owner: HOUSEHOLD });
    await as(db, OTHER);
    assert.equal(await visible(db, "current_memory", shared.id), 1);
    assert.equal((await remember(db, "Roommate's household note", { owner: HOUSEHOLD })).owner, HOUSEHOLD);
  }));

test("no one can write into another person's space", () =>
  withTx(appUrl, async (db) => {
    await as(db, OTHER);
    await assert.rejects(remember(db, "Sneaky note", { owner: FIRST }), /row-level security/);
  }));

test("with no one signed in, nothing is visible and nothing can be written", () =>
  withTx(appUrl, async (db) => {
    await as(db, FIRST);
    const m = await remember(db, "Private");
    const shared = await remember(db, "Shared", { owner: HOUSEHOLD });
    await as(db, "");
    assert.equal(await visible(db, "memory", m.id), 0);
    assert.equal(await visible(db, "memory", shared.id), 0);
    await assert.rejects(remember(db, "Anonymous"), /null value|row-level security/);
  }));

test("superseding keeps the owner of the memory it replaces", () =>
  withTx(appUrl, async (db) => {
    await as(db, FIRST);
    const shared = await remember(db, "Water every 3 days", { owner: HOUSEHOLD });
    await as(db, OTHER);
    const next = await remember(db, "Water every 4 days", { supersedes: shared.id });
    assert.equal(next.owner, HOUSEHOLD);
    await as(db, FIRST);
    assert.equal(await visible(db, "current_memory", next.id), 1);
    assert.equal(await visible(db, "current_memory", shared.id), 0);
  }));

test("no one can supersede a memory they cannot see", () =>
  withTx(appUrl, async (db) => {
    await as(db, FIRST);
    const m = await remember(db, "First person's plan");
    await as(db, OTHER);
    await assert.rejects(remember(db, "Overwrite it", { supersedes: m.id }));
  }));

test("embeddings and usage events follow their owner", () =>
  withTx(appUrl, async (db) => {
    await as(db, FIRST);
    const m = await remember(db, "Embedded note");
    await db.query(`insert into memory_embedding (memory_id, model, embedding) values ($1, 'test', '[1,0,0]')`, [m.id]);
    const { rows } = await db.query(`insert into event (kind, name, source) values ('tool_call', 'search_memories', 'test') returning id`);
    await as(db, OTHER);
    assert.equal((await db.query(`select count(*)::int as n from memory_embedding where memory_id = $1`, [m.id])).rows[0].n, 0);
    assert.equal(await visible(db, "event", String(rows[0].id)), 0);
  }));

test("a person signs in with their own token or any of their client tokens", () =>
  withTx(appUrl, async (db) => {
    const accounts = new Accounts(db);
    assert.deepEqual(await accounts.byToken(token), { id: FIRST, name: firstName, kind: "person", client: null });
    assert.deepEqual(await accounts.byToken(clientToken.token), { id: FIRST, name: firstName, kind: "person", client: clientToken.client });
    assert.equal(await accounts.byToken("not-a-token"), null);
  }));

test("a revoked client token no longer signs in, and each client has one live token", () =>
  withTx(ownerUrl, async (db) => {
    const accounts = new Accounts(db);
    await db.query(`insert into client_token (token_hash, account, client, revoked_at) values ($1, $2, 'old-tool', now())`, [hashToken("revoked-token"), OTHER]);
    assert.equal(await accounts.byToken("revoked-token"), null);
    await db.query(`insert into client_token (token_hash, account, client) values ($1, $2, 'old-tool')`, [hashToken("fresh-token"), OTHER]);
    assert.equal((await accounts.byToken("fresh-token"))?.client, "old-tool");
    await assert.rejects(
      db.query(`insert into client_token (token_hash, account, client) values ($1, $2, 'old-tool')`, [hashToken("second-token"), OTHER]),
      /client_token_live/,
    );
  }));

test("households cannot hold client tokens", () =>
  withTx(ownerUrl, async (db) => {
    await db.query(`insert into client_token (token_hash, account, client) values ($1, $2, 'tool')`, [hashToken("household-token"), HOUSEHOLD]);
    assert.equal(await new Accounts(db).byToken("household-token"), null);
  }));

test("the app can read client tokens but never write them", () =>
  withTx(appUrl, async (db) => {
    await assert.rejects(
      db.query(`insert into client_token (token_hash, account, client) values ($1, 1, 'sneaky')`, [hashToken("sneaky-token")]),
      /permission denied/,
    );
  }));
