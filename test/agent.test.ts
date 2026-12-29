import { test } from "node:test";
import assert from "node:assert/strict";
import { withServer, token, agent, firstName } from "./helpers.ts";

// An agent account is a chat model's own memory: it reads and writes its own space, reads only the
// household memories tagged agent-readable, can file new household tasks, and can change nothing else.
const as = (who: string) => (base: string, path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: `Bearer ${who}`, "content-type": "application/json", ...init.headers } });
const person = as(token), bot = as(agent.token);
const note = (title: string, extra: object = {}) => ({ method: "POST", body: JSON.stringify({ title, content: `${title}.`, kind: "fact", source: "test", ...extra }) });

test("an agent's memories live in its own space, which it reads and supersedes and people don't see", () =>
  withServer(async ({ base }) => {
    const res = await bot(base, "/api/memories", note("The user likes terse answers"));
    assert.equal(res.status, 201);
    const m = await res.json();
    assert.equal(m.space, agent.name);
    assert.equal(m.writer, agent.client);

    assert.equal((await (await bot(base, `/api/memories/${m.id}`)).json()).id, m.id);
    const next = await bot(base, `/api/memories/${m.id}/supersede`, note("The user likes very terse answers"));
    assert.equal(next.status, 201);
    assert.equal((await person(base, `/api/memories/${m.id}`)).status, 404);
  }));

test("an agent sees no person's memories and only the household memories tagged agent-readable", () =>
  withServer(async ({ base }) => {
    const mine = await (await person(base, "/api/memories", note("Alice's private plan"))).json();
    const shared = await (await person(base, "/api/memories", note("Alarm code location", { space: "household" }))).json();
    const open = await (await person(base, "/api/memories", note("Wifi name is Atlas", { space: "household", tags: ["agent-readable"] }))).json();

    assert.equal((await bot(base, `/api/memories/${mine.id}`)).status, 404);
    assert.equal((await bot(base, `/api/memories/${shared.id}`)).status, 404);
    assert.equal((await (await bot(base, `/api/memories/${open.id}`)).json()).title, "Wifi name is Atlas");
    const found = (await (await bot(base, "/api/memories?q=plan alarm wifi")).json()).map((m: { id: string }) => m.id);
    assert.deepEqual(found, [open.id]);
  }));

test("an agent can file a new household task but can't change household memories or write as a person", () =>
  withServer(async ({ base }) => {
    const task = await bot(base, "/api/memories", note("Look into the NAS fan noise", { space: "household", kind: "task", tags: ["task", "open"] }));
    assert.equal(task.status, 201);
    const filed = await task.json();
    assert.equal(filed.space, "household");
    assert.equal((await (await bot(base, `/api/memories/${filed.id}`)).json()).id, filed.id, "it sees the tasks it filed");
    assert.equal((await bot(base, `/api/memories/${filed.id}/supersede`, note("Look into the NAS, done"))).status, 400, "but can't change them");

    assert.equal((await bot(base, "/api/memories", note("A household fact", { space: "household" }))).status, 400);
    assert.equal((await bot(base, "/api/memories", note("Into Alice's space", { space: firstName }))).status, 400);

    const open = await (await person(base, "/api/memories", note("Wifi name is Atlas", { space: "household", tags: ["agent-readable"] }))).json();
    assert.equal((await bot(base, `/api/memories/${open.id}/supersede`, note("Wifi name is Evil"))).status, 400);
    assert.equal((await bot(base, `/api/memories/${open.id}/retract`, { method: "POST", body: JSON.stringify({ reason: "no", source: "test" }) })).status, 403, "nor retract them");
    assert.equal((await (await person(base, `/api/memories/${open.id}`)).json()).supersededBy, null);
  }));
