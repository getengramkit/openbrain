import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import { Memories } from "../src/memory.ts";
import { Events } from "../src/events.ts";
import { withTx, appUrl, ownerUrl } from "./helpers.ts";

const run = promisify(execFile);
const note = (over: Record<string, unknown> = {}) => ({
  title: "Sam's allergy",
  content: "Sam is allergic to penicillin.",
  kind: "fact",
  tags: ["health"],
  source: "test",
  ...over,
});
const embed = (db: pg.Client, id: string) =>
  db.query("insert into memory_embedding (memory_id, model, embedding) values ($1, 'test-model', '[1,0,0]')", [id]);
const count = async (db: pg.Client, sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0].n as number;

// A memory with three versions and a retraction, embedded, recalled and searched for, beside one that stays.
async function history(db: pg.Client) {
  const store = new Memories(db);
  const v1 = await store.remember(note());
  const v2 = await store.supersede(v1.id, note({ content: "Sam is allergic to penicillin and amoxicillin." }));
  const v3 = await store.supersede(v2.id, note({ title: "Sam's allergies" }));
  const gone = await store.retract(v3.id, "shouldn't be stored here", "test");
  const kept = await store.remember(note({ title: "Bins go out Tuesday", content: "Green bin too.", tags: [] }));
  for (const m of [v1, v3, kept]) await embed(db, m.id);
  const events = new Events(db);
  await events.record({ kind: "tool_call", name: "get_memory", source: "test", detail: { ids: [v2.id] } });
  await events.record({ kind: "tool_call", name: "search_memories", source: "test", detail: { query: "what is sam's allergy?", ids: [] } });
  await events.record({ kind: "tool_call", name: "search_memories", source: "test", detail: { query: "penicillin dose for the cat", ids: [] } });
  await events.record({ kind: "tool_call", name: "search_memories", source: "test", detail: { query: "bins", ids: [kept.id] } });
  return { chain: [v1.id, v2.id, v3.id, gone.id], kept: kept.id };
}

test("purge_memory deletes every version of a memory, its vectors and the events that name it, and nothing else", () =>
  withTx(ownerUrl, async (db) => {
    const { chain, kept } = await history(db);
    const { rows: [{ purged }] } = await db.query("select purge_memory($1) as purged", [chain[1]]);
    assert.deepEqual([...purged.ids].sort(), [...chain].sort(), "found from a middle version, both ways along the chain");
    assert.deepEqual({ embeddings: purged.embeddings, events: purged.events }, { embeddings: 2, events: 2 });
    assert.equal(await count(db, "select count(*)::int as n from memory where id = any($1)", [chain]), 0);
    assert.equal(await count(db, "select count(*)::int as n from memory_embedding where memory_id = any($1)", [chain]), 0);
    assert.equal(await count(db, "select count(*)::int as n from event where source = 'test' and detail::text ilike '%sam''s allerg%'"), 0,
      "a search for its title goes too");
    assert.equal(await count(db, "select count(*)::int as n from memory where id = $1", [kept]), 1);
    assert.equal(await count(db, "select count(*)::int as n from memory_embedding where memory_id = $1", [kept]), 1);
    assert.equal(await count(db, "select count(*)::int as n from event where source = 'test'"), 2, "the cat and the bins stay");
    assert.deepEqual(Object.keys(purged).sort(), ["embeddings", "events", "ids"], "it answers with ids and counts, never text");
  }));

test("purge_memory also deletes events holding phrases the operator names, and an unknown id purges nothing", () =>
  withTx(ownerUrl, async (db) => {
    const { chain } = await history(db);
    const { rows: [{ purged }] } = await db.query("select purge_memory($1, $2) as purged", [chain[0], ["PENICILLIN"]]);
    assert.equal(purged.events, 3, "the cat's search names penicillin");
    assert.equal(await count(db, "select count(*)::int as n from event where source = 'test'"), 1);
    const { rows: [{ none }] } = await db.query("select purge_memory($1) as none", ["01890000-0000-7000-8000-000000000000"]);
    assert.deepEqual(none, { ids: [], embeddings: 0, events: 0 });
  }));

test("memories stay immutable outside a purge, and only the database owner can purge", async () => {
  await withTx(ownerUrl, async (db) => {
    const { chain } = await history(db);
    await assert.rejects(db.query("delete from memory where id = $1", [chain[3]]), /memories are immutable/);
  });
  await withTx(appUrl, async (db) => {
    const m = await new Memories(db).remember(note());
    await assert.rejects(db.query("select purge_memory($1)", [m.id]), /permission denied/);
  });
});

test("expire_events deletes events past the retention limit and drops search text sooner; the app may run it", () =>
  withTx(appUrl, async (db) => {
    const events = new Events(db);
    const day = 86_400_000;
    const at = (days: number) => new Date(Date.now() - days * day);
    await events.record({ kind: "tool_call", name: "search_memories", source: "test", occurredAt: at(91), detail: { query: "old", ids: ["a"] } });
    await events.record({ kind: "tool_call", name: "search_memories", source: "test", occurredAt: at(31), detail: { query: "month old", ids: ["b"] } });
    await events.record({ kind: "tool_call", name: "search_memories", source: "test", occurredAt: at(1), detail: { query: "yesterday", ids: ["c"] } });
    const { rows: [expired] } = await db.query("select * from expire_events(90, 30)");
    assert.ok(expired.deleted >= 1 && expired.stripped >= 1, JSON.stringify(expired));
    const { rows } = await db.query("select detail from event where source = 'test' order by occurred_at");
    assert.deepEqual(rows.map((r) => r.detail), [{ ids: ["b"] }, { query: "yesterday", ids: ["c"] }]);
    await assert.rejects(db.query("update event set name = 'y'"), /permission denied/, "the app still can't change events itself");
  }));

test("expire_events with no limits deletes nothing and keeps every search's text", () =>
  withTx(appUrl, async (db) => {
    const events = new Events(db);
    await events.record({ kind: "tool_call", name: "search_memories", source: "test", occurredAt: new Date(Date.now() - 4000 * 86_400_000), detail: { query: "ancient", ids: ["a"] } });
    const { rows: [expired] } = await db.query("select * from expire_events(null, null)");
    assert.deepEqual(expired, { deleted: 0, stripped: 0 });
    const { rows } = await db.query("select detail from event where source = 'test'");
    assert.deepEqual(rows.map((r) => r.detail), [{ query: "ancient", ids: ["a"] }]);
  }));

// The script commits, so it purges only what it made itself, and a failure purges it here instead.
test("the purge script purges a memory by id as the owner and prints only ids and counts", async () => {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  const made: string[] = [];
  try {
    await db.query("select set_config('openbrain.viewer', '1', false)");
    const store = new Memories(db);
    const v1 = await store.remember(note({ title: "Purge script check" }));
    made.push(v1.id);
    const v2 = await store.supersede(v1.id, note({ title: "Purge script check", content: "Second version." }));
    await embed(db, v2.id);
    const other = await store.remember(note({ title: "Purge script second memory" }));
    made.push(other.id);
    // Ids it doesn't have, as an older backup lacks later versions, are skipped; each memory's history goes once.
    const missing = "01890000-0000-7000-8000-000000000000";
    const { stdout } = await run(process.execPath, ["scripts/purge.ts", missing, v2.id, v1.id, other.id], { env: { ...process.env, OPENBRAIN_OWNER_URL: ownerUrl } });
    const printed = JSON.parse(stdout.trim().split("\n").at(-1)!);
    assert.deepEqual([...printed.ids].sort(), [v1.id, v2.id, other.id].sort());
    assert.equal(printed.embeddings, 1);
    assert.doesNotMatch(stdout, /Purge script check|Second version/);
    assert.equal(await count(db, "select count(*)::int as n from memory where id = any($1)", [[v1.id, v2.id, other.id]]), 0);
    await assert.rejects(
      run(process.execPath, ["scripts/purge.ts", "not-an-id"], { env: { ...process.env, OPENBRAIN_OWNER_URL: ownerUrl } }),
      /memory id/,
    );
  } finally {
    for (const id of made) await db.query("select purge_memory($1)", [id]);
    await db.end();
  }
});

test("the purge script takes a document's id too: its text, sections and vectors go, and events holding a phrase", async () => {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  const made: string[] = [];
  const events: string[] = [];
  try {
    await db.query("select set_config('openbrain.viewer', '1', false)");
    const document = async (path: string) => {
      const { rows: [d] } = await db.query("insert into document (owner, author, path, title, content, hash) values (1, 1, $1, 'Purged handbook', 'secret text', 'x') returning id", [path]);
      made.push(d.id);
      const { rows: [s] } = await db.query("insert into document_section (document, owner, position, path, title, heading, body) values ($1, 1, 0, $2, 'Purged handbook', '', 'secret text') returning id", [d.id, path]);
      await db.query("insert into section_embedding (section, model, embedding) values ($1, 'test-model', '[1,0,0]')", [s.id]);
      return d.id as string;
    };
    const gone = await document("purge/gone.md"), kept = await document("purge/kept.md");
    const { rows: [e] } = await db.query("insert into event (kind, name, source, detail) values ('tool_call', 'search_memories', 'test', $1) returning id", [{ query: "purge-phrase-check" }]);
    events.push(e.id);
    const purge = () => run(process.execPath, ["scripts/purge.ts", gone, "--match", "purge-phrase-check"], { env: { ...process.env, OPENBRAIN_OWNER_URL: ownerUrl } });
    const { stdout } = await purge();
    assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)!), { ids: [gone], embeddings: 1, events: 1 });
    assert.doesNotMatch(stdout, /handbook|secret/);
    assert.equal(await count(db, "select count(*)::int as n from document_section where document = $1", [gone]), 0);
    assert.equal(await count(db, "select count(*)::int as n from document where id = $1", [kept]), 1);
    assert.deepEqual(JSON.parse((await purge()).stdout.trim().split("\n").at(-1)!).ids, [], "again, there is nothing left");
  } finally {
    await db.query("delete from document where id = any($1)", [made]);
    await db.query("delete from event where id = any($1)", [events]);
    await db.end();
  }
});
