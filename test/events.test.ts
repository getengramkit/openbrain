import { test } from "node:test";
import assert from "node:assert/strict";
import { Events, retentionFromEnv } from "../src/events.ts";
import { Memories } from "../src/memory.ts";
import { withTx, appUrl, fake } from "./helpers.ts";

test("record stores an event and ignores repeats of the same key", () =>
  withTx(appUrl, async (db) => {
    const events = new Events(db);
    assert.equal(await events.record({ kind: "skill", name: "pr-brief", source: "claude-code", key: "toolu_1" }), true);
    assert.equal(await events.record({ kind: "skill", name: "pr-brief", source: "claude-code", key: "toolu_1" }), false);
    const { rows } = await db.query("select count(*)::int as n from event where key = 'toolu_1'");
    assert.equal(rows[0].n, 1);
  }));

test("record drops detail values that look like secrets", () =>
  withTx(appUrl, async (db) => {
    const events = new Events(db);
    await events.record({ kind: "tool_call", name: "search_memories", source: "test", detail: { query: `find ${fake.githubToken()}` } });
    const { rows } = await db.query("select detail from event where source = 'test'");
    assert.deepEqual(rows[0].detail, { query: "[redacted]" });
  }));

test("app role cannot change events", () =>
  withTx(appUrl, async (db) => {
    await new Events(db).record({ kind: "skill", name: "x", source: "test" });
    await assert.rejects(db.query("update event set name = 'y'"), /permission denied/);
  }));

test("metrics summarise memories, skills, tool calls and recalls", () =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const events = new Events(db);
    const a = await store.remember({ title: "A", content: "alpha", kind: "fact", source: "slack" });
    const b = await store.remember({ title: "B", content: "beta", kind: "note", source: "dashboard" });
    await store.supersede(b.id, { title: "B2", content: "beta two", kind: "note", source: "dashboard" });
    for (const name of ["pr-brief", "pr-brief", "artifact-design"]) await events.record({ kind: "skill", name, source: "claude-code" });
    await events.record({ kind: "tool_call", name: "search_memories", source: "claude-code", detail: { query: "alpha", ids: [a.id] } });
    await events.record({ kind: "tool_call", name: "get_memory", source: "claude-code", detail: { ids: [a.id] } });

    const m = await events.metrics();
    assert.equal(m.totals.current, 2);
    assert.equal(m.totals.versions, 3);
    assert.equal(m.totals.superseded, 1);
    assert.deepEqual(m.topSkills.slice(0, 2), [
      { name: "pr-brief", count: 2 },
      { name: "artifact-design", count: 1 },
    ]);
    assert.deepEqual(m.toolCalls.map((t) => t.name).sort(), ["get_memory", "search_memories"]);
    assert.deepEqual(m.mostRecalled[0], { id: a.id, title: "A", count: 2 });
    assert.deepEqual(m.topQueries[0], { query: "alpha", count: 1 });
    assert.ok(m.neverRecalled.some((x) => x.title === "B2"));
    assert.ok(m.bySource.some((s) => s.name === "slack" && s.count === 1));
    assert.equal(m.weekly.length, 12);
    assert.equal(m.weekly.at(-1)!.count, 3);
  }));

test("expire with no retention set keeps every event and all its search text", () =>
  withTx(appUrl, async (db) => {
    const events = new Events(db);
    const at = (days: number) => new Date(Date.now() - days * 86_400_000);
    await events.record({ kind: "tool_call", name: "search_memories", source: "test", occurredAt: at(4000), detail: { query: "ancient", ids: ["x"] } });
    assert.deepEqual(await events.expire(), { deleted: 0, stripped: 0 });
    assert.deepEqual(await events.expire(retentionFromEnv({})), { deleted: 0, stripped: 0 });
    assert.deepEqual(await events.expire(retentionFromEnv({ EVENT_RETENTION_DAYS: "", QUERY_RETENTION_DAYS: "" })), { deleted: 0, stripped: 0 });
    const { rows } = await db.query("select detail from event where source = 'test'");
    assert.deepEqual(rows.map((r) => r.detail), [{ query: "ancient", ids: ["x"] }]);
  }));

test("retention comes from EVENT_RETENTION_DAYS and QUERY_RETENTION_DAYS, each a whole number of days, and is off unset", () => {
  assert.deepEqual(retentionFromEnv({}), { keepDays: null, queryDays: null });
  assert.deepEqual(retentionFromEnv({ EVENT_RETENTION_DAYS: "90", QUERY_RETENTION_DAYS: "30" }), { keepDays: 90, queryDays: 30 });
  assert.deepEqual(retentionFromEnv({ QUERY_RETENTION_DAYS: "30" }), { keepDays: null, queryDays: 30 });
  for (const bad of ["0", "-3", "1.5", "ninety"]) assert.throws(() => retentionFromEnv({ EVENT_RETENTION_DAYS: bad }), /EVENT_RETENTION_DAYS/);
});

test("expire keeps the days of events and of search text it is told", () =>
  withTx(appUrl, async (db) => {
    const events = new Events(db);
    const at = (days: number) => new Date(Date.now() - days * 86_400_000);
    await events.record({ kind: "tool_call", name: "search_memories", source: "test", occurredAt: at(100), detail: { query: "old" } });
    await events.record({ kind: "tool_call", name: "search_memories", source: "test", occurredAt: at(45), detail: { query: "older", ids: ["x"] } });
    const expired = await events.expire({ keepDays: 90, queryDays: 30 });
    assert.ok(expired.deleted >= 1 && expired.stripped >= 1);
    const { rows } = await db.query("select detail from event where source = 'test'");
    assert.deepEqual(rows.map((r) => r.detail), [{ ids: ["x"] }]);
    await assert.rejects(events.expire({ keepDays: 0 }), /at least a day/);
  }));
