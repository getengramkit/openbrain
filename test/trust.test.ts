import { test } from "node:test";
import assert from "node:assert/strict";
import { Memories, InvalidMemory, SecretDetected } from "../src/memory.ts";
import { withTx, appUrl, ownerUrl, fake } from "./helpers.ts";

const note = (over: Record<string, unknown> = {}) => ({
  title: "Atlas backups", content: "Atlas backs up nightly.", kind: "fact", source: "test", ...over,
}) as any;
const daysFromNow = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

test("a memory keeps how it is known, its outcome, its evidence and its limits", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const fields = {
      recheckOn: "2027-03-01", basis: "inferred", confidence: "low",
      outcome: { status: "failed", attempts: 3, successes: 0, error: "exit 1: disk full" },
      evidence: [{ type: "file", ref: "/var/log/backup.log", quote: "disk full" }],
      scope: "the December migration", effectiveFrom: "2026-12-01", effectiveTo: "2027-01-31", reopenWhen: "the disk is replaced",
    };
    const m = await store.remember(note(fields));
    const read = await store.get(m.id);
    for (const [k, v] of Object.entries(fields)) {
      assert.deepEqual((m as any)[k], v, `remember: ${k}`);
      assert.deepEqual((read as any)[k], v, `get: ${k}`);
    }
  }));

test("a memory without them reads as before, with no empty fields", () =>
  withTx(appUrl, async (db) => {
    const m = await new Memories(db).remember(note({ kind: "preference" }));
    for (const k of ["recheckOn", "basis", "confidence", "outcome", "evidence", "scope", "effectiveFrom", "effectiveTo", "reopenWhen", "qualifiers"]) {
      assert.ok(!(k in m), k);
    }
  }));

test("an outcome is verified only with a recorded check that passed, in the app and in the database", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    for (const outcome of [{ status: "verified" }, { status: "verified", check: { what: "restore test", passed: false } }]) {
      await assert.rejects(store.remember(note({ outcome })), (e) => e instanceof InvalidMemory && /done_unchecked/.test(e.message));
      await db.query("savepoint s");
      await assert.rejects(db.query("insert into memory (title, content, kind, source, outcome) values ('t', 'c', 'fact', 'test', $1)", [outcome]), /memory_verified_has_check/);
      await db.query("rollback to savepoint s");
    }
    const m = await store.remember(note({ outcome: { status: "verified", check: { what: "restore test", passed: true } } }));
    assert.equal(m.outcome!.status, "verified");
    await assert.rejects(store.remember(note({ outcome: { status: "tried", attempts: 1, successes: 2 } })), InvalidMemory);
  }));

test("a copied memory names what it was copied from, in the app and in the database", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    await assert.rejects(store.remember(note({ basis: "copied" })), (e) => e instanceof InvalidMemory && /evidence/.test(e.message));
    for (const evidence of [null, "[]"]) {
      await db.query("savepoint s");
      await assert.rejects(db.query("insert into memory (title, content, kind, source, basis, evidence) values ('t', 'c', 'fact', 'test', 'copied', $1)", [evidence]), /memory_copied_has_source/);
      await db.query("rollback to savepoint s");
    }
    assert.equal((await store.remember(note({ basis: "copied", evidence: [{ type: "url", ref: "https://example.test/a" }] }))).basis, "copied");
  }));

test("secrets are refused in the new text too, in the app and in the database", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const secret = fake.githubToken();
    for (const over of [{ outcome: { status: "failed", error: `401 for ${secret}` } }, { evidence: [{ type: "url", ref: `https://example.test/${secret}` }] }, { scope: secret }, { reopenWhen: secret }]) {
      await assert.rejects(store.remember(note(over)), SecretDetected);
    }
    for (const [column, value] of [["scope", secret], ["reopen_when", secret], ["outcome", { status: "failed", error: secret }], ["evidence", JSON.stringify([{ type: "url", ref: secret }])]]) {
      await db.query("savepoint s");
      await assert.rejects(db.query(`insert into memory (title, content, kind, source, ${column}) values ('t', 'c', 'fact', 'test', $1)`, [value]), /memory_trust_no_secrets/);
      await db.query("rollback to savepoint s");
    }
  }));

test("a supersede keeps an exception's limits unless it changes them, and starts afresh on how it is known", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const old = await store.remember(note({ scope: "this deploy", effectiveTo: "2027-01-31", reopenWhen: "it fails", basis: "inferred", confidence: "low", recheckOn: "2027-01-01" }));
    const next = await store.supersede(old.id, note({ content: "Corrected." }));
    assert.equal(next.scope, "this deploy");
    assert.equal(next.effectiveTo, "2027-01-31");
    assert.equal(next.reopenWhen, "it fails");
    assert.ok(!("basis" in next) && !("confidence" in next));
    assert.notEqual(next.recheckOn, "2027-01-01");
    const standing = await store.supersede(next.id, note({ scope: null, effectiveTo: null, reopenWhen: null }));
    assert.ok(!("scope" in standing) && !("effectiveTo" in standing) && !("reopenWhen" in standing));
  }));

test("due lists what is past its recheck date, longest overdue first, by its own date or its kind's", () =>
  withTx(ownerUrl, async (db) => {
    const store = new Memories(db);
    const source = "due-test";
    const late = await store.remember(note({ source, recheckOn: daysFromNow(-2) }));
    const later = await store.remember(note({ source, recheckOn: daysFromNow(-9) }));
    await store.remember(note({ source, recheckOn: daysFromNow(5) }));
    await store.remember(note({ source }));
    const old = async (kind: string, recheckOn: string | null = null) =>
      (await db.query("insert into memory (title, content, kind, source, created_at, recheck_on) values ('old', 'c', $1, $2, now() - interval '400 days', $3) returning id", [kind, source, recheckOn])).rows[0].id;
    const aged = await old("fact");
    await old("preference");
    await old("fact", "infinity");
    const due = await store.search({ due: true, source });
    assert.deepEqual(due.map((m) => m.id), [aged, later.id, late.id]);
    assert.match(due[0]!.qualifiers!, /recheck due since/);
    assert.deepEqual((await store.search({ due: true, source, query: "nightly" })).map((m) => m.id).sort(), [late.id, later.id].sort());
    // Superseding is the fresh look: the memory leaves the list.
    await store.supersede(late.id, note({ source }));
    assert.ok(!(await store.search({ due: true, source })).some((m) => m.title === "Atlas backups" && m.id !== later.id));
  }));

test("a memory that never needs a recheck says so", () =>
  withTx(appUrl, async (db) => {
    const m = await new Memories(db).remember(note({ recheckOn: "never" }));
    assert.equal(m.recheckOn, "never");
  }));

test("inEffect leaves out what has ended or not begun; without it they are returned, labelled", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const source = "effect-test";
    const now = await store.remember(note({ source, effectiveFrom: daysFromNow(0), effectiveTo: daysFromNow(0) }));
    const always = await store.remember(note({ source }));
    const ended = await store.remember(note({ source, effectiveTo: daysFromNow(-1) }));
    const future = await store.remember(note({ source, effectiveFrom: daysFromNow(2) }));
    for (const query of [undefined, "nightly"]) {
      const ids = async (o: object) => (await store.search({ source, query, ...o })).map((m) => m.id).sort();
      assert.deepEqual(await ids({ inEffect: true }), [now.id, always.id].sort());
      assert.deepEqual(await ids({}), [now.id, always.id, ended.id, future.id].sort());
    }
    assert.match(ended.qualifiers!, new RegExp(`ended ${daysFromNow(-1)}`));
    await assert.rejects(store.remember(note({ effectiveFrom: "2027-02-01", effectiveTo: "2027-01-01" })), InvalidMemory);
  }));

test("the current_memory view carries the new columns", () =>
  withTx(appUrl, async (db) => {
    const m = await new Memories(db).remember(note({ scope: "one" }));
    assert.equal((await db.query("select scope from current_memory where id = $1", [m.id])).rows[0].scope, "one");
  }));

test("an app's export of an end user holds these fields where a memory has them, and only there", () =>
  withTx(ownerUrl, async (db) => {
    const app = (await db.query("insert into account (name, kind) values ('trust-app', 'app') returning id")).rows[0].id;
    const as = (id: string) => db.query("select set_config('openbrain.viewer', $1, true)", [String(id)]);
    await as(app);
    const user = (await db.query("select account_id from create_end_user('u1')")).rows[0].account_id;
    await as(user);
    const store = new Memories(db);
    await store.remember(note({ title: "limited", scope: "one trip", effectiveTo: "2027-01-31", recheckOn: "never" }));
    await store.remember(note({ title: "plain" }));
    await as(app);
    const { memories } = (await db.query("select export_end_user('u1') as x")).rows[0].x;
    const by = Object.fromEntries(memories.map((m: any) => [m.title, m]));
    assert.equal(by.limited.scope, "one trip");
    assert.equal(by.limited.effectiveTo, "2027-01-31");
    assert.equal(by.limited.recheckOn, "infinity");
    assert.ok(!("scope" in by.plain) && "supersedes" in by.plain);
  }));
