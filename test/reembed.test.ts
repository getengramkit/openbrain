import { test } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { Memories } from "../src/memory.ts";
import { embedPending, reembed, type Embedder, type Scope } from "../src/embeddings.ts";
import { withTx, appUrl } from "./helpers.ts";

// Topic axes stand in for meaning, as in embeddings.test.ts.
const topics = [/car|automobile|truck/i, /dinner|recipe|pasta/i, /server|cluster|k8s/i];
const fakeEmbedder = (calls: string[][] = []): Embedder => ({
  model: "fake-3d",
  async embed(texts) {
    calls.push(texts);
    return texts.map((t) => {
      const v = topics.map((re) => (re.test(t) ? 1 : 0));
      return v.some(Boolean) ? v : [0.01, 0.01, 0.01];
    });
  },
});
const inTx = (db: pg.Client): Scope => (fn) => fn(db);
const note = (title: string, content: string) => ({ title, content, kind: "note", source: "test" });

// Replaces a memory's stored vector, as a different embedder (or a bad one) would have left it.
async function storeVector(db: pg.Client, id: string, v: number[]) {
  await db.query(`delete from memory_embedding where memory_id = $1 and model = 'fake-3d'`, [id]);
  await db.query(`insert into memory_embedding (memory_id, model, embedding) values ($1, 'fake-3d', $2::vector)`, [id, `[${v.join(",")}]`]);
}
const stored = async (db: pg.Client, id: string) =>
  JSON.parse((await db.query(`select embedding::text v from memory_embedding where memory_id = $1 and model = 'fake-3d'`, [id])).rows[0].v);

async function setup(db: pg.Client) {
  const embedder = fakeEmbedder();
  const store = new Memories(db, { embedder });
  const car = await store.remember(note("Car", "The car is blue."));
  const dinner = await store.remember(note("Dinner", "Pasta on fridays."));
  await embedPending(inTx(db), embedder);
  return { embedder, store, car, dinner };
}

test("a check finds the memories whose stored vector the embedder no longer gives, and changes nothing", () =>
  withTx(appUrl, async (db) => {
    const { embedder, car, dinner } = await setup(db);
    await storeVector(db, dinner.id, [0, 0, 1]);

    const report = await reembed(inTx(db), embedder);
    assert.equal(report.checked, 2);
    assert.equal(report.rewritten, 0);
    assert.deepEqual(report.drifted.map((d) => d.id), [dinner.id]);
    assert.ok(report.drifted[0]!.cosine < 0.01);
    assert.ok(report.minCosine < 0.01);
    assert.deepEqual(await stored(db, dinner.id), [0, 0, 1]);
    assert.deepEqual(await stored(db, car.id), [1, 0, 0]);
  }));

test("apply rewrites only the drifted vectors, and search by meaning finds the memory again", () =>
  withTx(appUrl, async (db) => {
    const { embedder, store, dinner } = await setup(db);
    await storeVector(db, dinner.id, [0, 0, 1]);
    assert.deepEqual((await store.search({ query: "recipe" })).map((m) => m.id), []);

    const report = await reembed(inTx(db), embedder, { apply: true });
    assert.equal(report.rewritten, 1);
    assert.deepEqual(await stored(db, dinner.id), [0, 1, 0]);
    assert.deepEqual((await store.search({ query: "recipe" })).map((m) => m.id), [dinner.id]);
    assert.deepEqual((await reembed(inTx(db), embedder)).drifted, []);
  }));

test("apply with all rewrites every vector, and memories with no vector are embedded too", () =>
  withTx(appUrl, async (db) => {
    const { embedder } = await setup(db);
    const fresh = await new Memories(db).remember(note("Cluster", "k8s on three nodes."));

    const report = await reembed(inTx(db), embedder, { apply: true, all: true });
    assert.equal(report.rewritten, 2);
    assert.equal(report.missing, 1);
    assert.deepEqual(await stored(db, fresh.id), [0, 0, 1]);
  }));

test("a check reports memories with no vector without embedding them", () =>
  withTx(appUrl, async (db) => {
    const { embedder } = await setup(db);
    const fresh = await new Memories(db).remember(note("Cluster", "k8s on three nodes."));
    const report = await reembed(inTx(db), embedder);
    assert.equal(report.missing, 1);
    assert.equal((await db.query(`select 1 from memory_embedding where memory_id = $1`, [fresh.id])).rowCount, 0);
  }));

test("pages through more memories than one batch", () =>
  withTx(appUrl, async (db) => {
    const embedder = fakeEmbedder();
    const store = new Memories(db, { embedder });
    for (let i = 0; i < 5; i++) await store.remember(note(`Car ${i}`, "A truck."));
    await embedPending(inTx(db), embedder);
    const calls: string[][] = [];
    const report = await reembed(inTx(db), fakeEmbedder(calls), { batch: 2 });
    assert.equal(report.checked, 5);
    assert.deepEqual(calls.map((c) => c.length), [2, 2, 1]);
  }));
