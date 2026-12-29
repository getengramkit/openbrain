import { test } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { embedQuery, Memories } from "../src/memory.ts";
import { embedPending, type Embedder, type Scope } from "../src/embeddings.ts";
import { withTx, appUrl } from "./helpers.ts";

// Three topic axes stand in for meaning, so "automobile" lands next to "car" without sharing a word.
const topics = [/car|automobile|truck|vehicle/i, /dinner|recipe|pasta|food/i, /server|cluster|k8s/i];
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

// The test connection stands in for a request's scope: one transaction, rolled back at the end.
const inTx = (db: pg.Client): Scope => (fn) => fn(db);

const note = (title: string, content: string) => ({ title, content, kind: "note", source: "test" });

test("searches asking the same question at once share one embedding of it, which isn't kept", async () => {
  const calls: string[][] = [], embedder = fakeEmbedder(calls);
  const [a, b, other] = await Promise.all([embedQuery({ embedder }, "car"), embedQuery({ embedder }, "car"), embedQuery({ embedder }, "dinner")]);
  assert.equal(a, "[1,0,0]");
  assert.deepEqual([b, other], [a, "[0,1,0]"]);
  assert.deepEqual(calls, [["car"], ["dinner"]]);
  await embedQuery({ embedder }, "car");
  assert.equal(calls.length, 3, "asked again once it was answered");
  await embedQuery({ embedder: fakeEmbedder(calls) }, "car");
  assert.equal(calls.length, 4, "another embedder embeds for itself");
});

test("a shared embedding that fails leaves each search to its keywords, and the next one asks again", async () => {
  let asked = 0;
  const warnings: string[] = [], warn = (m: string) => { warnings.push(m); };
  const embedder: Embedder = { model: "fake-3d", embed: async () => { if (++asked === 1) throw new Error("down"); return [[1, 0, 0]]; } };
  assert.deepEqual(await Promise.all([embedQuery({ embedder, warn }, "car"), embedQuery({ embedder, warn }, "car")]), [null, null]);
  assert.deepEqual([asked, warnings.length], [1, 2]);
  assert.equal(await embedQuery({ embedder, warn }, "car"), "[1,0,0]");
});

test("embedPending embeds memories that have no vector for the model, once", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    await store.remember(note("Car", "The car is blue."));
    await store.remember(note("Dinner", "Pasta on fridays."));
    const calls: string[][] = [];
    const embedder = fakeEmbedder(calls);

    assert.equal(await embedPending(inTx(db), embedder), 2);
    assert.equal(await embedPending(inTx(db), embedder), 0);
    assert.equal(calls.length, 1);
    assert.match(calls[0]![0]!, /Car\n\nThe car is blue\./);
  }));

test("search finds memories by meaning when an embedder is set", () =>
  withTx(appUrl, async (db) => {
    const embedder = fakeEmbedder();
    const store = new Memories(db, { embedder });
    const car = await store.remember(note("Car", "The car is blue."));
    await store.remember(note("Dinner", "Pasta on fridays."));
    await embedPending(inTx(db), embedder);

    assert.deepEqual((await store.search({ query: "automobile" })).map((m) => m.id), [car.id]);
    assert.deepEqual(await new Memories(db).search({ query: "automobile" }), []);
  }));

test("keyword matches still rank when the meaning search finds nothing", () =>
  withTx(appUrl, async (db) => {
    const embedder = fakeEmbedder();
    const store = new Memories(db, { embedder });
    const m = await store.remember(note("Kubeconfig", "Lives at ~/.kube/k3s.yaml"));
    await embedPending(inTx(db), embedder);
    assert.deepEqual((await store.search({ query: "k3s.yaml" })).map((x) => x.id), [m.id]);
  }));

test("search falls back to keywords when the embedder fails", () =>
  withTx(appUrl, async (db) => {
    const broken: Embedder = { model: "fake-3d", embed: async () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })) };
    const warnings: string[] = [];
    const store = new Memories(db, { embedder: broken, warn: (msg) => warnings.push(msg) });
    const m = await store.remember(note("Car", "The car is blue."));
    assert.deepEqual((await store.search({ query: "car" })).map((x) => x.id), [m.id]);
    assert.equal(warnings[0], "search by meaning unavailable, using keywords only: TypeError ECONNREFUSED");
  }));

test("superseded memories stay out of meaning results", () =>
  withTx(appUrl, async (db) => {
    const embedder = fakeEmbedder();
    const store = new Memories(db, { embedder });
    const old = await store.remember(note("Car", "The car is blue."));
    const next = await store.supersede(old.id, note("Car", "The car is red now."));
    await embedPending(inTx(db), embedder);
    assert.deepEqual((await store.search({ query: "automobile" })).map((m) => m.id), [next.id]);
  }));

test("only current memories are embedded: not superseded versions, not retractions", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const old = await store.remember(note("Car", "The car is blue."));
    const next = await store.supersede(old.id, note("Car", "The car is red now."));
    const gone = await store.remember(note("Dinner", "Pasta on fridays."));
    await store.retract(gone.id, "Wrong.", "test");
    const kept = await store.remember(note("Server", "The cluster has three nodes."));

    const calls: string[][] = [];
    assert.equal(await embedPending(inTx(db), fakeEmbedder(calls)), 2);
    assert.deepEqual(calls.flat().map((t) => t.split("\n")[0]).sort(), ["Car", "Server"]);
    const { rows } = await db.query("select memory_id from memory_embedding where model = 'fake-3d' order by 1");
    assert.deepEqual(rows.map((r) => r.memory_id).sort(), [next.id, kept.id].sort());
  }));

const viewAs = (db: pg.Client, id: number) => db.query("select set_config('openbrain.viewer', $1, true)", [String(id)]);

test("search by meaning reaches a current memory past many closer ones that were retracted", () =>
  withTx(appUrl, async (db) => {
    const embedder = fakeEmbedder();
    const store = new Memories(db, { embedder });
    for (let i = 0; i < 120; i++) {
      const old = await store.remember(note(`Car ${i}`, "The car is blue."));
      await embedPending(inTx(db), embedder);
      await store.retract(old.id, "sold", "test");
    }
    const truck = await store.remember(note("Pickup", "A red truck, mostly about vehicles but also dinner."));
    await embedPending(inTx(db), embedder);
    assert.deepEqual((await store.search({ query: "automobile" })).map((m) => m.id), [truck.id]);
  }));

// nomic-embed-text's 768 dimensions have a vector index (migration 20261223000001); the planner is pushed onto it here.
const nomic = (axis: (t: string) => number[]): Embedder => ({
  model: "nomic-embed-text",
  embed: async (texts) => texts.map((t) => [...axis(t), ...new Array(765).fill(0.001)]),
});

test("search by meaning through the vector index keeps to what the viewer may see", () =>
  withTx(appUrl, async (db) => {
    const embedder = nomic((t) => topics.map((re) => (re.test(t) ? 1 : 0.01)));
    await db.query("set local enable_seqscan = off");
    await viewAs(db, 3);
    const theirs = new Memories(db, { embedder });
    for (let i = 0; i < 60; i++) await theirs.remember(note(`Their car ${i}`, "A car."));
    await embedPending(inTx(db), embedder);
    await viewAs(db, 1);
    const store = new Memories(db, { embedder });
    const mine = await store.remember(note("My truck", "A truck, and pasta on fridays."));
    await embedPending(inTx(db), embedder);
    assert.deepEqual((await store.search({ query: "automobile" })).map((m) => m.id), [mine.id]);
  }));

test("embedPending with since leaves older memories for the next full pass", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    await store.remember(note("Car", "The car is blue."));
    const calls: string[][] = [];
    assert.equal(await embedPending(inTx(db), fakeEmbedder(calls), 4, new Date(Date.now() + 60_000)), 0);
    assert.equal(calls.length, 0);
    assert.equal(await embedPending(inTx(db), fakeEmbedder(calls)), 1);
  }));
