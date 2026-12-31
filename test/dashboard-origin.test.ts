import { test } from "node:test";
import assert from "node:assert/strict";
import { other, token, withServer } from "./helpers.ts";

const ORIGIN = "https://dashboard.example";
const options = { dashboard: { origin: ORIGIN } };
const ask = (base: string, path: string, origin?: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}`, ...(origin && { origin }), ...init.headers } });

test("the dashboard's pages may call the API from a browser, and no other site's may", () =>
  withServer(async ({ base }) => {
    const preflight = await fetch(`${base}/api/map`, { method: "OPTIONS", headers: { origin: ORIGIN, "access-control-request-method": "GET", "access-control-request-headers": "authorization" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), ORIGIN);
    assert.match(preflight.headers.get("access-control-allow-headers")!, /authorization/);
    assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
    const res = await ask(base, "/api/whoami", ORIGIN);
    assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN);
    const refused = await fetch(`${base}/api/whoami`, { headers: { origin: ORIGIN } });
    assert.equal(refused.status, 401);
    assert.equal(refused.headers.get("access-control-allow-origin"), ORIGIN, "so the page can say why");
    assert.equal((await ask(base, "/api/whoami", "https://elsewhere.example")).headers.get("access-control-allow-origin"), null);
    assert.equal((await ask(base, "/login", ORIGIN)).headers.get("access-control-allow-origin"), null, "pages aren't the API");
  }, options));

test("with no dashboard set, no site's pages may call the API", () =>
  withServer(async ({ base }) => {
    assert.equal((await ask(base, "/api/whoami", ORIGIN)).headers.get("access-control-allow-origin"), null);
  }));

test("the map is the newest current memories the caller sees, without their content", () =>
  withServer(async ({ base, store }) => {
    const save = (title: string) => store.remember({ title, content: "The content.", kind: "fact", source: "test", tags: ["map"] });
    const first = await save("First"), second = await save("Second"), third = await save("Third");
    const newer = await store.supersede(second.id, { title: "Second, again", content: "The content.", kind: "fact", source: "test" });
    const map = await (await ask(base, "/api/map?limit=2")).json();
    assert.equal(map.memories.length, 2);
    assert.equal(map.more, true);
    assert.deepEqual(map.links, []);
    const all = await (await ask(base, "/api/map?limit=500")).json();
    const ids = all.memories.map((m: { id: string }) => m.id);
    assert.ok([first.id, third.id, newer.id].every((id) => ids.includes(id)) && !ids.includes(second.id));
    assert.deepEqual(Object.keys(all.memories[0]).sort(), ["author", "createdAt", "id", "kind", "space", "tags", "title"]);
    const theirs = await (await ask(base, "/api/map?limit=500", undefined, { headers: { authorization: `Bearer ${other.token}` } })).json();
    assert.ok(!theirs.memories.some((m: { id: string }) => m.id === first.id));
    for (const limit of ["0", "501", "ten"]) assert.equal((await ask(base, `/api/map?limit=${limit}`)).status, 400, limit);
  }));
