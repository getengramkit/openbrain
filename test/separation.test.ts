import { test } from "node:test";
import assert from "node:assert/strict";
import { withServer, token, other, login, firstName, clientToken } from "./helpers.ts";

// Each person's tools and dashboard reach only their own and household memories.
const as = (who: string) => (base: string, path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: `Bearer ${who}`, "content-type": "application/json", ...init.headers } });
const first = as(token), second = as(other.token);
const note = (title: string, extra: object = {}) => ({ method: "POST", body: JSON.stringify({ title, content: `${title}.`, kind: "fact", source: "test", ...extra }) });

test("a memory is saved to its writer's space and hidden from everyone else", () =>
  withServer(async ({ base }) => {
    const res = await first(base, "/api/memories", note("Alice's private plan"));
    assert.equal(res.status, 201);
    const m = await res.json();
    assert.equal(m.space, firstName);

    assert.equal((await second(base, `/api/memories/${m.id}`)).status, 404);
    assert.deepEqual(await (await second(base, "/api/memories?q=private")).json(), []);
    assert.equal((await second(base, `/api/memories/${m.id}/supersede`, note("Hijacked"))).status, 404);
    assert.equal((await (await first(base, `/api/memories/${m.id}`)).json()).id, m.id);
  }));

test("household memories are shared, and either person can supersede them", () =>
  withServer(async ({ base }) => {
    const shared = await (await first(base, "/api/memories", note("Chop on the 13th", { space: "household" }))).json();
    assert.equal(shared.space, "household");
    assert.equal((await (await second(base, `/api/memories/${shared.id}`)).json()).title, "Chop on the 13th");

    const next = await (await second(base, `/api/memories/${shared.id}/supersede`, note("Chop on the 14th"))).json();
    assert.equal(next.space, "household");
    assert.equal((await (await first(base, `/api/memories/${shared.id}`)).json()).supersededBy, next.id);
  }));

test("no one can write into another person's space, or a space that does not exist", () =>
  withServer(async ({ base }) => {
    assert.equal((await second(base, "/api/memories", note("Into Alice's space", { space: firstName }))).status, 400);
    assert.equal((await second(base, "/api/memories", note("Nowhere", { space: "nobody" }))).status, 400);
  }));

test("a jot starting with household: is saved to the household", () =>
  withServer(async ({ base }) => {
    const m = await (await second(base, "/api/jot", { method: "POST", body: JSON.stringify({ text: "household: decision: Water every 3 days\nUntil the trays are plumbed.", source: "test" }) })).json();
    assert.equal(m.space, "household");
    assert.equal(m.kind, "decision");
    assert.equal(m.title, "Water every 3 days");
  }));

test("usage metrics count only the signed-in person's events", () =>
  withServer(async ({ base }) => {
    await first(base, "/api/events", { method: "POST", body: JSON.stringify([{ kind: "skill", name: "dataviz", source: "test" }]) });
    const mine = await (await first(base, "/api/metrics")).json();
    const theirs = await (await second(base, "/api/metrics")).json();
    assert.ok(mine.topSkills.some((s: { name: string }) => s.name === "dataviz"));
    assert.ok(!theirs.topSkills.some((s: { name: string }) => s.name === "dataviz"));
  }));

test("the dashboard shows each person their own memories", () =>
  withServer(async ({ base }) => {
    await first(base, "/api/memories", note("Alice dashboard note"));
    const cookie = await login(base, { name: other.name, password: other.password });
    const html = await (await fetch(`${base}/`, { headers: { cookie } })).text();
    assert.ok(!html.includes("Alice dashboard note"));
  }));

test("every version records the person who wrote it, and a writer can't name someone else", () =>
  withServer(async ({ base }) => {
    const shared = await (await first(base, "/api/memories", note("Fix the gutter", { space: "household", author: other.name }))).json();
    assert.equal(shared.author, firstName);
    const next = await (await second(base, `/api/memories/${shared.id}/supersede`, note("Fix the gutter, done", { author: firstName }))).json();
    assert.equal(next.author, other.name);
    const history = await (await first(base, `/api/memories/${next.id}/history`)).json();
    assert.deepEqual(history.map((m: { author: string }) => m.author), [firstName, other.name]);
  }));

test("GET /api/whoami names the account a token signs in as", () =>
  withServer(async ({ base }) => {
    assert.deepEqual(await (await first(base, "/api/whoami")).json(), { account: firstName });
    assert.deepEqual(await (await second(base, "/api/whoami")).json(), { account: other.name });
    assert.equal((await fetch(base + "/api/whoami")).status, 401);
  }));

test("GET /api/whoami also names the client a client token was made for", () =>
  withServer(async ({ base }) => {
    assert.deepEqual(await (await as(clientToken.token)(base, "/api/whoami")).json(), { account: firstName, client: clientToken.client });
  }));

test("a list or search can be narrowed to one space the person sees: their own or the household's", () =>
  withServer(async ({ base }) => {
    const mine = await (await first(base, "/api/memories", note("Alice keeps the seed list"))).json();
    const shared = await (await first(base, "/api/memories", note("The seed list is in the shed", { space: "household" }))).json();
    const theirs = await (await second(base, "/api/memories", note("Bob's seed list"))).json();
    const ids = async (path: string) => (await (await first(base, path)).json()).map((m: { id: string }) => m.id);

    assert.deepEqual(await ids(`/api/memories?space=${firstName}`), [mine.id]);
    assert.deepEqual(await ids("/api/memories?space=household"), [shared.id]);
    assert.deepEqual(await ids(`/api/memories?q=seed&space=${firstName}`), [mine.id]);
    assert.deepEqual(await ids("/api/memories?q=seed&space=household"), [shared.id]);
    assert.deepEqual((await ids("/api/memories?q=seed")).sort(), [mine.id, shared.id].sort());
    // Another person's space is out of reach either way: naming it finds nothing.
    assert.deepEqual(await ids(`/api/memories?space=${other.name}`), []);
    assert.ok(theirs.id);
  }));
