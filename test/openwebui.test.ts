import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Accounts } from "../src/accounts.ts";
import { webuiUser } from "../src/openwebui.ts";
import { apps, clientToken, firstName, other, ownerUrl, token, webuiEmails, webuiToken, withServer, withTx } from "./helpers.ts";

// Open WebUI's tool calls carry one client token for everyone and an HS256 JWT naming the user
// (X-OpenWebUI-User-Jwt). With OPENWEBUI_JWT_SECRET set, OpenBrain acts as the person the JWT names.
const SECRET = "test-openwebui-jwt-secret";
const now = () => Math.floor(Date.now() / 1000);
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

// Signs claims the way Open WebUI's _mint_forward_user_jwt does (PyJWT, HS256).
function mint(claims: Record<string, unknown>, secret = SECRET, header: object = { alg: "HS256", typ: "JWT" }) {
  const unsigned = `${b64(header)}.${b64(claims)}`;
  return `${unsigned}.${createHmac("sha256", secret).update(unsigned).digest("base64url")}`;
}
const claimsFor = (email: string, extra: Record<string, unknown> = {}) =>
  ({ sub: "user-id", email, name: "Someone", role: "user", iss: "open-webui", iat: now(), exp: now() + 300, ...extra });

const call = (base: string, path: string, headers: Record<string, string>, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { "content-type": "application/json", ...headers } });
const viaWebui = (jwt?: string) => ({ authorization: `Bearer ${webuiToken}`, ...(jwt ? { "x-openwebui-user-jwt": jwt } : {}) });
const note = (title: string) => ({ method: "POST", body: JSON.stringify({ title, content: `${title}.`, kind: "fact", source: "test" }) });

test("a JWT signed with the shared secret names a lowercased email", () => {
  assert.deepEqual(webuiUser(mint(claimsFor("Bob@Example.TEST")), SECRET), { email: "bob@example.test" });
});

test("a JWT is refused when its signature, issuer, expiry, algorithm or shape is wrong", () => {
  const t = now();
  assert.throws(() => webuiUser(undefined, SECRET), /missing X-OpenWebUI-User-Jwt/);
  assert.throws(() => webuiUser("not.a-jwt", SECRET), /not a JWT/);
  assert.throws(() => webuiUser(mint(claimsFor("a@b.test"), "another-secret"), SECRET), /signature/);
  assert.throws(() => webuiUser(mint(claimsFor("a@b.test", { iss: "someone-else" })), SECRET), /issued by open-webui/);
  assert.throws(() => webuiUser(mint(claimsFor("a@b.test", { exp: t - 120, iat: t - 420 })), SECRET, t), /expired/);
  assert.throws(() => webuiUser(mint(claimsFor("a@b.test", { exp: undefined })), SECRET), /expired/);
  assert.throws(() => webuiUser(mint(claimsFor("a@b.test", { iat: t + 600, exp: t + 900 })), SECRET, t), /future/);
  assert.throws(() => webuiUser(mint(claimsFor("a@b.test"), SECRET, { alg: "none" }), SECRET), /HS256/);
  assert.throws(() => webuiUser(mint(claimsFor("")), SECRET), /email/);
  // The same bytes with a non-canonical encoding of the signature are not the same token.
  const jwt = mint(claimsFor("a@b.test"));
  assert.throws(() => webuiUser(`${jwt}=`, SECRET), /not a JWT|signature/);
});

test("a JWT up to 30 seconds past its expiry is still accepted, for clock skew between pods", () => {
  const t = now();
  assert.equal(webuiUser(mint(claimsFor("a@b.test", { iat: t - 320, exp: t - 20 })), SECRET, t).email, "a@b.test");
});

test("signatures match other HS256 implementations (the RFC 7519 / jwt.io example token)", () => {
  // The signature is the published one for these exact parts. The token has no iss, so it fails after the signature check.
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const example = `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub: "1234567890", name: "John Doe", iat: 1516239022 })}.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c`;
  assert.throws(() => webuiUser(example, "your-256-bit-secret", 1516239022), /issued by open-webui/);
  assert.throws(() => webuiUser(example, "wrong-secret", 1516239022), /signature/);
});

test("an Open WebUI request with a valid JWT acts as the person it names, in their own space", () =>
  withServer(async ({ base }) => {
    const mine = await (await call(base, "/api/memories", { authorization: `Bearer ${token}` }, note("Alice's private plan"))).json();
    const asOther = viaWebui(mint(claimsFor(webuiEmails.other.toUpperCase())));

    const res = await call(base, "/api/memories", asOther, note("Bob's own note"));
    assert.equal(res.status, 201);
    const theirs = await res.json();
    assert.equal(theirs.space, other.name);
    // The author is the person the JWT names, not the owner of the token Open WebUI signs in with.
    assert.equal(theirs.author, other.name);
    assert.equal(theirs.metadata.client, "open-webui");

    assert.equal((await call(base, `/api/memories/${mine.id}`, asOther)).status, 404);
    const found = await (await call(base, "/api/memories?q=private", asOther)).json();
    assert.ok(!found.some((m: { id: string }) => m.id === mine.id));

    const asFirst = viaWebui(mint(claimsFor(webuiEmails.first)));
    assert.equal((await (await call(base, `/api/memories/${mine.id}`, asFirst)).json()).id, mine.id);
    assert.equal((await call(base, `/api/memories/${theirs.id}`, asFirst)).status, 404);
  }, { openWebuiJwtSecret: SECRET }));

test("an Open WebUI MCP call with a valid JWT remembers into the named person's space", () =>
  withServer(async ({ base }) => {
    const res = await call(base, "/mcp", { ...viaWebui(mint(claimsFor(webuiEmails.other))), accept: "application/json, text/event-stream" }, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "save_memory", arguments: { title: "MCP note", content: "Written through Open WebUI.", kind: "fact", source: "open-webui" } },
      }),
    });
    assert.equal(res.status, 200);
    const memory = (await res.json()).result.structuredContent;
    assert.equal(memory.space, other.name);
    assert.equal(memory.metadata.client, "open-webui");
  }, { openWebuiJwtSecret: SECRET }));

test("a memory an Open WebUI model writes is recorded as written by open-webui, whatever its metadata claims", () =>
  withServer(async ({ base }) => {
    const res = await call(base, "/mcp", { ...viaWebui(mint(claimsFor(webuiEmails.first))), accept: "application/json, text/event-stream" }, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "save_memory", arguments: { title: "Claims to be Claude", content: "A note.", kind: "note", tags: ["local"], source: "claude-code", metadata: { client: "claude-code-atlas" } } },
      }),
    });
    const memory = (await res.json()).result.structuredContent;
    assert.equal(memory.writer, "open-webui");
    assert.equal(memory.metadata.client, "claude-code-atlas");
  }, { openWebuiJwtSecret: SECRET }));

test("an Open WebUI request without a valid JWT naming a known person is refused, never run as the token's owner", () =>
  withServer(async ({ base }) => {
    const t = now();
    const refused = {
      "missing header": [undefined, /missing X-OpenWebUI-User-Jwt/],
      "bad signature": [mint(claimsFor(webuiEmails.other), "not-the-secret"), /signature/],
      expired: [mint(claimsFor(webuiEmails.other, { iat: t - 900, exp: t - 600 })), /expired/],
      "wrong issuer": [mint(claimsFor(webuiEmails.other, { iss: "elsewhere" })), /issued by open-webui/],
      "unknown email": [mint(claimsFor("stranger@example.test")), /no OpenBrain account has Open WebUI email stranger@example.test/],
    } as const;
    for (const [why, [jwt, message]] of Object.entries(refused)) {
      const read = await call(base, "/api/memories", viaWebui(jwt));
      assert.equal(read.status, 401, why);
      assert.match((await read.json()).error, message, why);
      assert.equal((await call(base, "/api/memories", viaWebui(jwt), note(`Refused: ${why}`))).status, 401, why);
      assert.equal((await call(base, "/mcp", viaWebui(jwt), { method: "POST", body: "{}" })).status, 401, why);
    }
    const written = await (await call(base, "/api/memories?q=refused", { authorization: `Bearer ${token}` })).json();
    assert.deepEqual(written, []);
  }, { openWebuiJwtSecret: SECRET }));

test("without OPENWEBUI_JWT_SECRET, the Open WebUI token acts as its owner and the header is ignored", () =>
  withServer(async ({ base }) => {
    for (const jwt of [undefined, mint(claimsFor(webuiEmails.other))]) {
      const m = await (await call(base, "/api/memories", viaWebui(jwt), note("Owner's note via Open WebUI"))).json();
      assert.equal(m.space, firstName);
      assert.equal(m.metadata.client, "open-webui");
    }
  }));

test("tokens of other clients ignore the Open WebUI header", () =>
  withServer(async ({ base }) => {
    const jwt = mint(claimsFor(webuiEmails.other));
    const own = await (await call(base, "/api/memories", { authorization: `Bearer ${token}`, "x-openwebui-user-jwt": jwt }, note("Own token"))).json();
    assert.equal(own.space, firstName);
    const tool = await (await call(base, "/api/memories", { authorization: `Bearer ${clientToken.token}`, "x-openwebui-user-jwt": jwt }, note("Tool token"))).json();
    assert.equal(tool.space, firstName);
    assert.equal(tool.metadata.client, clientToken.client);
  }, { openWebuiJwtSecret: SECRET }));

test("an Open WebUI email finds its person whatever its case, and is stored lowercase, unique, and only for people", () =>
  withTx(ownerUrl, async (db) => {
    const accounts = new Accounts(db);
    assert.equal((await accounts.byWebuiEmail(webuiEmails.other.toUpperCase()))?.id, other.id);
    assert.equal(await accounts.byWebuiEmail("nobody@example.test"), null);
    await db.query("savepoint s");
    await assert.rejects(db.query(`update account set webui_email = 'Mixed@Example.test' where id = $1`, [other.id]), /check/);
    await db.query("rollback to savepoint s");
    await assert.rejects(db.query(`update account set webui_email = $1 where id = 1`, [webuiEmails.other]), /unique|duplicate/);
    await db.query("rollback to savepoint s");
    await assert.rejects(db.query(`update account set webui_email = 'house@example.test' where kind = 'household'`), /check/);
  }));

const rememberViaWebui = async (base: string, args: object) => {
  const res = await call(base, "/mcp", { ...viaWebui(mint(claimsFor(webuiEmails.first))), accept: "application/json, text/event-stream" }, {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "save_memory", arguments: { content: "Run the tests.", source: "open-webui", ...args } } }),
  });
  return (await res.json()).result;
};

test("an Open WebUI model that remembers a task is told to use file_task, and nothing is stored", () =>
  withServer(async ({ base }) => {
    for (const args of [{ title: "By kind", kind: "task" }, { title: "By tag", kind: "note", tags: ["task", "open"] }]) {
      const r = await rememberViaWebui(base, args);
      assert.equal(r.isError, true, args.title);
      assert.match(r.content[0].text, /file_task/);
    }
    const found = await (await call(base, "/api/memories?query=Run%20the%20tests", { authorization: `Bearer ${token}` })).json();
    assert.deepEqual(found, []);
  }, { openWebuiJwtSecret: SECRET, taskHosts: ["atlas"] }));

test("an Open WebUI model may remember a task where there is no file_task", () =>
  withServer(async ({ base }) => {
    const r = await rememberViaWebui(base, { title: "By kind", kind: "task" });
    assert.equal(r.structuredContent.kind, "task");
  }, { openWebuiJwtSecret: SECRET }));

test("other tools may still remember a task over MCP", () =>
  withServer(async ({ base }) => {
    const res = await call(base, "/mcp", { authorization: `Bearer ${clientToken.token}`, accept: "application/json, text/event-stream" }, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "save_memory", arguments: { title: "From Claude Code", content: "Run the tests.", kind: "task", tags: ["task", "open"], source: "claude-code" } } }),
    });
    const r = (await res.json()).result;
    assert.equal(r.isError, undefined);
    assert.equal(r.structuredContent.kind, "task");
  }));

test("an app's key named open-webui acts for its end users, never as the person a JWT names", () =>
  withServer(async ({ base }) => {
    await call(base, "/api/end-users", { authorization: `Bearer ${apps.first.token}` }, { method: "POST", body: JSON.stringify({ id: "alice" }) });
    const headers = { authorization: `Bearer ${apps.first.webuiToken}`, "x-openwebui-user-jwt": mint(claimsFor(webuiEmails.first)) };
    assert.deepEqual(await (await call(base, "/api/whoami", headers)).json(), { account: apps.first.name, app: apps.first.name, client: "open-webui" });
    const acting = await (await call(base, "/api/whoami", { ...headers, "x-end-user": "alice" })).json();
    assert.equal(acting.endUser, "alice");
    assert.notEqual(acting.account, firstName);
  }, { openWebuiJwtSecret: SECRET }));
