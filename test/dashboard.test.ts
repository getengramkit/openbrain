import { test } from "node:test";
import assert from "node:assert/strict";
import { withServer, login, postForm, fake } from "./helpers.ts";

const note = (over: Record<string, unknown> = {}) => ({
  title: "Backups go to Keybase",
  content: "Nightly `pg_dump` to Keybase.\n\n- encrypted at rest\n- kept 30 days",
  kind: "decision",
  tags: ["backup"],
  source: "test",
  ...over,
});

const page = async (url: string, cookie = "") => {
  const res = await fetch(url, { headers: { cookie } });
  return { status: res.status, type: res.headers.get("content-type"), html: await res.text() };
};

test("home lists current memories", () =>
  withServer(async ({ base, store }) => {
    const cookie = await login(base);
    await store.remember(note());
    const { status, type, html } = await page(`${base}/`, cookie);
    assert.equal(status, 200);
    assert.match(type!, /text\/html/);
    assert.match(html, /Backups go to Keybase/);
    assert.match(html, /backup/);
  }));

test("home searches and filters", () =>
  withServer(async ({ base, store }) => {
    const cookie = await login(base);
    await store.remember(note());
    await store.remember(note({ title: "Atlas GPU", content: "RTX 5070 Ti", kind: "fact", tags: ["atlas"] }));
    const byQuery = (await page(`${base}/?q=keybase`, cookie)).html;
    assert.match(byQuery, /Backups go to Keybase/);
    assert.doesNotMatch(byQuery, /Atlas GPU/);
    const byTag = (await page(`${base}/?tag=atlas`, cookie)).html;
    assert.match(byTag, /Atlas GPU/);
    assert.doesNotMatch(byTag, /Backups go to Keybase/);
  }));

test("memory page renders Markdown safely and shows history", () =>
  withServer(async ({ base, store }) => {
    const cookie = await login(base);
    const old = await store.remember(note({ title: "<script>alert(1)</script>" }));
    const next = await store.supersede(old.id, note({ content: "Keybase and the NAS. <img src=x onerror=alert(1)>" }));

    const oldPage = (await page(`${base}/m/${old.id}`, cookie)).html;
    assert.doesNotMatch(oldPage, /<script>alert/);
    assert.match(oldPage, /&lt;script&gt;/);
    assert.match(oldPage, /<code>pg_dump<\/code>/);
    assert.match(oldPage, /<li>encrypted at rest<\/li>/);
    assert.match(oldPage, new RegExp(`Superseded by.*href="/m/${next.id}"`, "s"));

    const nextPage = (await page(`${base}/m/${next.id}`, cookie)).html;
    assert.doesNotMatch(nextPage, /<img/);
    assert.match(nextPage, new RegExp(`href="/m/${old.id}"`));
  }));

test("missing memory is a 404 page", () =>
  withServer(async ({ base }) => {
    const cookie = await login(base);
    assert.equal((await page(`${base}/m/0193f5b2-7c4e-7a10-9d3b-2f6c8e1a4b5d`, cookie)).status, 404);
    assert.equal((await page(`${base}/m/nope`, cookie)).status, 400);
  }));

test("jotting from the dashboard stores a parsed note", () =>
  withServer(async ({ base, store }) => {
    const cookie = await login(base);
    const res = await postForm(base, "/memories", cookie, { content: "decision: buy a UPS #homelab\nThe NAS needs it." });
    assert.equal(res.status, 303);
    const id = res.headers.get("location")!.replace("/m/", "");
    const m = await store.get(id);
    assert.equal(m.title, "Buy a UPS #homelab");
    assert.equal(m.kind, "decision");
    assert.deepEqual(m.tags, ["homelab"]);
    assert.equal(m.source, "dashboard");
  }));

test("a jot with a secret is refused and not stored", () =>
  withServer(async ({ base, store }) => {
    const cookie = await login(base);
    const res = await postForm(base, "/memories", cookie, { content: `deploy key ${fake.githubToken()}` });
    assert.equal(res.status, 422);
    assert.match(await res.text(), /secret/);
    assert.deepEqual(await store.search({ source: "dashboard" }), []);
  }));

test("supersede and retract from the memory page", () =>
  withServer(async ({ base, store }) => {
    const cookie = await login(base);
    const m = await store.remember(note());
    const page1 = (await page(`${base}/m/${m.id}`, cookie)).html;
    assert.match(page1, /name="content"/);

    const res = await postForm(base, `/m/${m.id}/supersede`, cookie, { title: "Backups v2", content: "Keybase and NAS", kind: "decision", tags: "backup, nas" });
    assert.equal(res.status, 303);
    const next = await store.get(res.headers.get("location")!.replace("/m/", ""));
    assert.equal(next.supersedes, m.id);
    assert.deepEqual(next.tags, ["backup", "nas"]);

    const r = await postForm(base, `/m/${next.id}/retract`, cookie, { reason: "Changed plans" });
    assert.equal(r.status, 303);
    assert.equal((await store.get(next.id)).supersededBy !== null, true);
  }));

test("metrics page shows skills, tool calls and totals", () =>
  withServer(async ({ base, store, events }) => {
    const cookie = await login(base);
    await store.remember(note());
    await events.record({ kind: "skill", name: "pr-brief", source: "claude-code" });
    await events.record({ kind: "tool_call", name: "search_memories", source: "claude-code", detail: { query: "backups" } });
    const { status, html } = await page(`${base}/metrics`, cookie);
    assert.equal(status, 200);
    assert.match(html, /pr-brief/);
    assert.match(html, /search_memories/);
    assert.match(html, /backups/);
  }));
