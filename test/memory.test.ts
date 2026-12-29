import { test } from "node:test";
import assert from "node:assert/strict";
import { Memories, SecretDetected, AlreadySuperseded, NotFound } from "../src/memory.ts";
import { withTx, appUrl, ownerUrl, fake } from "./helpers.ts";

const note = (over: Record<string, unknown> = {}) => ({
  title: "Atlas GPU",
  content: "Atlas has an RTX 5070 Ti with 16 GB of VRAM.",
  kind: "fact",
  tags: ["atlas", "hardware"],
  source: "test",
  ...over,
});

test("remember stores a memory and returns it", () =>
  withTx(appUrl, async (db) => {
    const m = await new Memories(db).remember(note());
    assert.match(m.id, /^[0-9a-f-]{36}$/);
    assert.equal(m.title, "Atlas GPU");
    assert.deepEqual(m.tags, ["atlas", "hardware"]);
    assert.equal(m.supersedes, null);
    assert.ok(m.createdAt instanceof Date);
  }));

test("remember rejects secrets before they reach the database", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    await assert.rejects(store.remember(note({ content: `token ${fake.githubToken()}` })), SecretDetected);
    await assert.rejects(store.remember(note({ metadata: { key: fake.awsKey() } })), SecretDetected);
    await assert.rejects(store.remember(note({ tags: [fake.githubToken()] })), SecretDetected);
    const { rows } = await db.query("select count(*)::int as n from memory where source = 'test'");
    assert.equal(rows[0].n, 0);
  }));

test("the database rejects private keys even without the app", () =>
  withTx(appUrl, async (db) => {
    await assert.rejects(
      db.query("insert into memory (title, content, kind, source) values ('k', $1, 'note', 'test')", [fake.privateKey()]),
      /memory_no_secrets/,
    );
  }));

test("the app role cannot update or delete memories", () =>
  withTx(appUrl, async (db) => {
    const m = await new Memories(db).remember(note());
    await db.query("savepoint s");
    await assert.rejects(db.query("update memory set content = 'x' where id = $1", [m.id]), /permission denied/);
    await db.query("rollback to savepoint s");
    await assert.rejects(db.query("delete from memory where id = $1", [m.id]), /permission denied/);
  }));

test("even the owner cannot update, delete or truncate memories", () =>
  withTx(ownerUrl, async (db) => {
    const m = await new Memories(db).remember(note());
    for (const sql of ["update memory set content = 'x' where id = $1", "delete from memory where id = $1"]) {
      await db.query("savepoint s");
      await assert.rejects(db.query(sql, [m.id]), /memories are immutable/);
      await db.query("rollback to savepoint s");
    }
    await assert.rejects(db.query("truncate memory cascade"), /memories are immutable/);
  }));

test("supersede replaces a memory in current results but keeps history", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const old = await store.remember(note());
    const next = await store.supersede(old.id, note({ content: "Atlas has an RTX 5070 Ti (16 GB) and an AMD iGPU." }));
    assert.equal(next.supersedes, old.id);

    const current = await store.search({ query: "Atlas" });
    assert.deepEqual(current.map((m) => m.id), [next.id]);

    const all = await store.search({ query: "Atlas", includeSuperseded: true });
    assert.equal(all.length, 2);

    assert.equal((await store.get(old.id)).supersededBy, next.id);
    assert.deepEqual((await store.history(old.id)).map((m) => m.id), [old.id, next.id]);
    assert.deepEqual((await store.history(next.id)).map((m) => m.id), [old.id, next.id]);
  }));

test("supersede without tags keeps the old tags; explicit tags, even empty, replace them", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const old = await store.remember(note());
    const { tags: _, ...untagged } = note({ content: "v2" });
    const kept = await store.supersede(old.id, untagged);
    assert.deepEqual(kept.tags, ["atlas", "hardware"]);
    const replaced = await store.supersede(kept.id, note({ content: "v3", tags: ["gpu"] }));
    assert.deepEqual(replaced.tags, ["gpu"]);
    const cleared = await store.supersede(replaced.id, note({ content: "v4", tags: [] }));
    assert.deepEqual(cleared.tags, []);
  }));

test("a memory can only be superseded once", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const old = await store.remember(note());
    const next = await store.supersede(old.id, note({ content: "v2" }));
    await assert.rejects(store.supersede(old.id, note({ content: "v2 again" })), (e: unknown) => {
      assert.ok(e instanceof AlreadySuperseded);
      assert.equal(e.supersededBy, next.id);
      return true;
    });
  }));

test("superseding or getting a missing memory fails with NotFound", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const missing = "0193f5b2-7c4e-7a10-9d3b-2f6c8e1a4b5d";
    await assert.rejects(store.supersede(missing, note()), NotFound);
    await assert.rejects(store.get(missing), NotFound);
  }));

test("retract hides a memory and the retraction from current results", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const m = await store.remember(note());
    const r = await store.retract(m.id, "Wrong machine.", "test");
    assert.equal(r.kind, "retraction");
    assert.deepEqual(await store.search({ query: "Atlas" }), []);
    assert.deepEqual((await store.history(m.id)).map((x) => x.id), [m.id, r.id]);
  }));

test("search matches stemmed words, identifiers and filters", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const a = await store.remember(note({ title: "Kubeconfig", content: "Clusters are configured in ~/.kube/k3s.yaml", kind: "reference", tags: ["k8s"] }));
    const b = await store.remember(note({ title: "Backups", content: "Backing up nightly to Keybase", kind: "decision", tags: ["backup"] }));

    assert.deepEqual((await store.search({ query: "backup" })).map((m) => m.id), [b.id]);
    assert.deepEqual((await store.search({ query: "k3s.yaml" })).map((m) => m.id), [a.id]);
    assert.deepEqual((await store.search({ kind: "reference", source: "test" })).map((m) => m.id), [a.id]);
    assert.deepEqual((await store.search({ tags: ["backup"], source: "test" })).map((m) => m.id), [b.id]);
    assert.equal((await store.search({ source: "test", limit: 1 })).length, 1);
  }));

test("remember validates its input", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    await assert.rejects(store.remember(note({ title: "" })), /title/);
    await assert.rejects(store.remember(note({ kind: "Not A Kind!" })), /kind/);
  }));

test("a query whose words are not all in one memory falls back to memories with any of them", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const backups = await store.remember(note({ title: "Backups", content: "Nightly pg_dump goes to Keybase and the NAS." }));
    const kube = await store.remember(note({ title: "Kubeconfig", content: "Clusters are configured in k3s.yaml.", kind: "reference" }));

    assert.deepEqual((await store.search({ query: "keybase nas" })).map((m) => m.id), [backups.id]);
    assert.deepEqual((await store.search({ query: "keybase zebra" })).map((m) => m.id), [backups.id]);
    assert.deepEqual((await store.search({ query: "zebra giraffe" })).map((m) => m.id), []);
    assert.deepEqual((await store.search({ query: "keybase k3s.yaml" })).map((m) => m.id).sort(), [backups.id, kube.id].sort());
  }));

test("the any-word fallback still applies exclusions and leaves later pages alone", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    await store.remember(note({ title: "Old backups", content: "Keybase was the old target." }));
    const nas = await store.remember(note({ title: "New backups", content: "The NAS is the target." }));

    assert.deepEqual((await store.search({ query: "keybase nas zebra -old" })).map((m) => m.id), [nas.id]);
    assert.deepEqual(await store.search({ query: "keybase zebra", offset: 5 }), []);
  }));

test("when few memories match every word, memories matching some of the words follow them", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const roadmap = await store.remember(note({ title: "Q1 roadmap", content: "Priya owns the Q1 roadmap draft for the first week of January." }));
    const key = await store.remember(note({ title: "Stripe key", content: "The Stripe live key expires January 8." }));
    await store.remember(note({ title: "Lunch", content: "The team likes Thai Basil." }));

    assert.deepEqual((await store.search({ query: "first week of January" })).map((m) => m.id), [roadmap.id, key.id]);
    assert.deepEqual((await store.search({ query: "first week of January", limit: 1 })).map((m) => m.id), [roadmap.id]);
  }));

test("the database sets a memory's author to the signed-in account, whatever the insert says", () =>
  withTx(appUrl, async (db) => {
    const { rows } = await db.query(
      `insert into memory (title, content, kind, source, author) values ('t', 'c', 'fact', 'test', 3) returning author`,
    );
    assert.equal(rows[0].author, "1");
  }));
