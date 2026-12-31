import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { connect as dial } from "node:net";
import { hashToken } from "../src/accounts.ts";
import { InvalidProof, publicKeyOf, verifyProof } from "../src/proofs.ts";
import { clientToken, other, ownerUrl, token, withServer, withTx } from "./helpers.ts";
import pg from "pg";

// A dashboard on another site connects once with a token that only reads and a public key whose private half its page
// holds; the page then signs its own short proofs, each for this brain's own address alone.
const ORIGIN = "https://dashboard.example";
const BRAIN = "https://brain.example";
// A claim left out of a proof.
const NONE = Symbol("none");
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const now = () => Math.floor(Date.now() / 1000);
const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const raw = (key: KeyObject) => key.export({ format: "jwk" }).x!;

function proof(kid: string, { iat = now(), exp = iat + 300, aud = BRAIN as unknown, header = {}, key = privateKey }: { iat?: number; exp?: number; aud?: unknown; header?: object; key?: KeyObject } = {}) {
  const body = `${part({ alg: "EdDSA", typ: "dashboard-proof+jwt", kid, ...header })}.${part({ iat, exp, aud: aud === NONE ? undefined : aud })}`;
  return `${body}.${sign(null, Buffer.from(body), key).toString("base64url")}`;
}

const ID = randomUUID();
const known = async (id: string) => (id === ID ? { publicKey } : null);

test("a proof signed with its connection's key says which connection it is for and when it ends", async () => {
  const iat = now();
  const checked = await verifyProof(proof(ID, { iat }), known, BRAIN);
  assert.equal(checked.id, ID);
  assert.equal(checked.expires, iat + 300);
  assert.equal(checked.connection.publicKey, publicKey);
});

test("a proof is refused when anything about it is wrong", async () => {
  const another = generateKeyPairSync("ed25519").privateKey;
  const good = proof(ID), [head, , signature] = good.split(".");
  const wrong: [string, string, RegExp][] = [
    ["signed by another key", proof(ID, { key: another }), /signature/],
    ["changed after signing", `${head}.${part({ iat: now(), exp: now() + 3600, aud: BRAIN })}.${signature}`, /signature/],
    ["for another brain", proof(ID, { aud: "https://other.example" }), /for https:\/\/other\.example, not this brain/],
    ["for this brain's host on another port", proof(ID, { aud: `${BRAIN}:8443` }), /not this brain/],
    ["for no brain", proof(ID, { aud: NONE }), /names no brain/],
    ["for several", proof(ID, { aud: [BRAIN] }), /names no brain/],
    ["another algorithm", proof(ID, { header: { alg: "none" } }), /signed/],
    ["another kind of token", proof(ID, { header: { typ: "JWT" } }), /signed/],
    ["an extension it doesn't know", proof(ID, { header: { crit: ["b64"], b64: false } }), /signed/],
    ["no connection named", proof(ID, { header: { kid: undefined } }), /connection/],
    ["an unknown or ended connection", proof(randomUUID()), /connect it again/],
    ["expired", proof(ID, { iat: now() - 400 }), /expired.*clock/],
    ["from the future", proof(ID, { iat: now() + 120 }), /future.*clock/],
    ["good for too long", proof(ID, { exp: now() + 301 }), /too long/],
    ["ending before it begins", proof(ID, { exp: now() - 1 }), /times/],
    ["no times", `${head}.${part({})}.${sign(null, Buffer.from(`${head}.${part({})}`), privateKey).toString("base64url")}`, /times/],
    ["not a proof", "a.b.c", /not a dashboard's proof/],
  ];
  for (const [what, jwt, why] of wrong) await assert.rejects(verifyProof(jwt, known, BRAIN), (e) => e instanceof InvalidProof && why.test(e.message), what);
});

test("a proof good for exactly five minutes, or a few seconds out either way, is taken", async () => {
  for (const iat of [now(), now() + 20, now() - 320]) await verifyProof(proof(ID, { iat }), known, BRAIN);
});

test("a public key is 32 bytes of base64url and nothing else", () => {
  assert.equal(publicKeyOf(raw(publicKey))?.length, 32);
  for (const bad of [undefined, 7, "", "abc", raw(publicKey) + "=", raw(publicKey) + "A", Buffer.alloc(32).toString("base64"), Buffer.alloc(31).toString("base64url"), "!".repeat(43), "A".repeat(42) + "B"])
    assert.equal(publicKeyOf(bad), null, String(bad));
});

// Limits are the owner role's to set, so they are committed, and cleared after each test.
async function limited(access: Record<string, string> | null, fn: (set: (access: Record<string, string> | null) => Promise<void>) => Promise<void>) {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  const set = async (to: Record<string, string> | null) => {
    await db.query("delete from client_limit where account = 1 and client = $1", [clientToken.client]);
    if (!to) return;
    await db.query("insert into client_limit (account, client) values (1, $1)", [clientToken.client]);
    for (const [space, may] of Object.entries(to))
      await db.query("insert into client_access (account, client, space, access) select 1, $1, id, $3 from account where name = $2", [clientToken.client, space, may]);
  };
  try {
    await set(access);
    await fn(set);
  } finally {
    await set(null);
    await db.end();
  }
}
const options = () => ({ dashboard: { origin: ORIGIN }, publicUrl: `${BRAIN}/` });
const call = (base: string, bearer: string, path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" } });
const connect = (base: string, bearer: string, body: unknown = { publicKey: raw(publicKey) }) =>
  call(base, bearer, "/api/dashboard-connections", { method: "POST", body: JSON.stringify(body) });
const connected = async (base: string) => (await (await connect(base, clientToken.token)).json()).id as string;

test("a token that only reads connects the dashboard's key, whose proofs then read as it does and write nothing", () =>
  limited({ household: "read" }, () => withServer(async ({ base, store }) => {
    const shared = await store.remember({ title: "Bins go out Monday", content: "Bins.", kind: "fact", source: "test", space: "household" });
    const mine = await store.remember({ title: "A private matter", content: "Mine.", kind: "fact", source: "test" });
    const made = await connect(base, clientToken.token);
    assert.equal(made.status, 201);
    const { id } = await made.json();
    assert.notEqual(await connected(base), id, "connecting again is another connection");
    assert.equal((await call(base, proof(id), `/api/memories/${shared.id}`)).status, 200);
    assert.equal((await call(base, proof(id), `/api/memories/${mine.id}`)).status, 404);
    assert.equal((await (await call(base, proof(id), "/api/whoami")).json()).onlyReads, true);
    const write = await call(base, proof(id), "/api/memories", { method: "POST", body: JSON.stringify({ title: "No", content: "No.", kind: "fact", source: "test", space: "household" }) });
    assert.equal(write.status, 403);
    const forged = await call(base, proof(id, { key: generateKeyPairSync("ed25519").privateKey }), "/api/memories");
    assert.equal(forged.status, 401, "a proof signed with another key");
    assert.match((await forged.json()).error, /signature/);
    assert.equal((await call(base, proof(randomUUID()), "/api/memories")).status, 401, "a connection that was never made");
  }, options())));

test("a proof made for another address is refused here, so whoever that address reaches can't replay it", () =>
  limited({ household: "read" }, () => withServer(async ({ base }) => {
    const id = await connected(base);
    for (const aud of ["https://attacker.example", "http://brain.example", "https://brain.example.evil"]) {
      const replayed = await call(base, proof(id, { aud }), "/api/memories");
      assert.equal(replayed.status, 401, aud);
      assert.match((await replayed.json()).error, /not this brain \(https:\/\/brain\.example\)/, aud);
    }
    assert.equal((await call(base, proof(id, { aud: NONE }), "/api/whoami")).status, 401, "one that names no brain");
    assert.equal((await call(base, proof(id), "/api/memories")).status, 200, "the same connection's proof for this brain");
  }, options())));

test("without its own address set, a brain takes no proof, as it can't tell whom one is for", () =>
  limited({ household: "read" }, () => withServer(async ({ base }) => {
    const id = await connected(base);
    const res = await call(base, proof(id), "/api/memories");
    assert.equal(res.status, 401);
    assert.match((await res.json()).error, /PUBLIC_URL/);
  }, { dashboard: { origin: ORIGIN } })));

// A raw request, so its path reaches the brain as written: fetch would resolve the dots first.
function rawRequest(base: string, method: string, path: string, bearer: string): Promise<string> {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = dial(Number(port), "127.0.0.1", () =>
      socket.write(`${method} ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${bearer}\r\nConnection: close\r\n\r\n`));
    let data = "";
    socket.on("data", (d) => (data += d)).on("end", () => resolve(data)).on("error", reject);
  });
}

test("a proof's way to end its connection can't be walked out of with dots in the path", () =>
  limited({ household: "read" }, () => withServer(async ({ base }) => {
    const id = await connected(base);
    for (const path of ["/api/dashboard-connections/../spaces/household", "/api/dashboard-connections/%2e%2e/spaces/household", `/api/dashboard-connections/${id}/../../spaces/household`]) {
      const reply = await rawRequest(base, "DELETE", path, proof(id));
      assert.match(reply, /^HTTP\/1\.1 403 /, path);
      assert.match(reply, /only reads/, path);
    }
    assert.equal((await call(base, proof(id), "/api/memories")).status, 200, "the connection is still open");
  }, options())));

test("a token limited to some spaces, or a proof made with it, can't read what the person's tools searched for", () =>
  limited({ household: "read" }, () => withServer(async ({ base }) => {
    const id = await connected(base);
    for (const path of ["/api/metrics", "/api/../api/metrics", "/api/%2e%2e/api/metrics"]) assert.equal((await call(base, proof(id), path)).status, 403, path);
    const refused = await call(base, clientToken.token, "/api/metrics");
    assert.equal(refused.status, 403, "the token itself");
    assert.match((await refused.json()).error, /limited/);
    assert.equal((await call(base, clientToken.token, "/api/memories")).status, 200, "it still reads its spaces");
  }, options())));

test("a tool's token without limits still reads the usage numbers", () =>
  withServer(async ({ base }) => assert.equal((await call(base, clientToken.token, "/api/metrics")).status, 200), options()));

test("whoami says a token only reads once it can't write anywhere", () =>
  withServer(async ({ base }) => {
    const who = async () => (await (await fetch(`${base}/api/whoami`, { headers: { authorization: `Bearer ${clientToken.token}` } })).json()).onlyReads;
    assert.equal(await who(), undefined);
    await limited({ household: "read" }, async (set) => {
      assert.equal(await who(), true);
      await set({ household: "write" });
      assert.equal(await who(), undefined);
    });
  }));

test("only a tool's token that only reads may connect a dashboard, with a key that is one", () =>
  limited(null, (set) => withServer(async ({ base }) => {
    assert.equal((await connect(base, token)).status, 403, "the person's own token");
    assert.equal((await connect(base, clientToken.token)).status, 403, "no limits");
    await set({ owner: "read", household: "write" });
    assert.equal((await connect(base, clientToken.token)).status, 403, "one space it writes to");
    await set({ owner: "read" });
    for (const body of [{}, { publicKey: "short" }, { publicKey: Buffer.alloc(33).toString("base64url") }, { pass: "a.b.c" }, null]) {
      const res = await connect(base, clientToken.token, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match((await res.json()).error, /publicKey/);
    }
    const id = await connected(base);
    assert.equal((await call(base, proof(id), "/api/memories")).status, 200);
    await set({ owner: "write" });
    const widened = await call(base, proof(id), "/api/memories");
    assert.equal(widened.status, 401, "its limits were widened");
    assert.match((await widened.json()).error, /connect it again/);
  }, options())));

test("a proof ends its own connection, and no other", () =>
  limited({ owner: "read" }, () => withServer(async ({ base, db }) => {
    const id = await connected(base), sibling = await connected(base);
    const theirs = await call(base, proof(id), `/api/dashboard-connections/${sibling}`, { method: "DELETE" });
    assert.equal(theirs.status, 403, "another connection of the same token");
    assert.equal((await call(base, proof(sibling), "/api/memories")).status, 200, "which still works");
    assert.equal((await call(base, proof(id), `/api/dashboard-connections/${id}`, { method: "DELETE" })).status, 204);
    assert.equal((await call(base, proof(id), "/api/memories")).status, 401);
    const { rows } = await db.query("select count(*)::int as n from dashboard_connection where token_hash = $1 and ended_at is null", [hashToken(clientToken.token)]);
    assert.equal(rows[0].n, 1);
    assert.equal((await call(base, token, `/api/dashboard-connections/${sibling}`, { method: "DELETE" })).status, 404, "another token's connection");
    assert.equal((await call(base, clientToken.token, `/api/dashboard-connections/${sibling}`, { method: "DELETE" })).status, 204, "its token ends any of its connections");
    assert.equal((await call(base, proof(sibling), "/api/memories")).status, 401);
  }, options())));

test("revoking the token a connection was made with stops its proofs at once", () =>
  limited({ owner: "read" }, () => withServer(async ({ base }) => {
    const id = await connected(base);
    assert.equal((await call(base, proof(id), "/api/memories")).status, 200);
    const db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    const revoke = (at: string) => db.query(`update client_token set revoked_at = ${at} where token_hash = $1`, [hashToken(clientToken.token)]);
    try {
      await revoke("now()");
      assert.equal((await call(base, proof(id), "/api/memories")).status, 401);
    } finally {
      await revoke("null");
      await db.end();
    }
  }, options())));

test("a stream ends when the proof that opened it does", () =>
  limited({ owner: "read" }, () => withServer(async ({ base }) => {
    const id = await connected(base);
    const opened = Date.now();
    const res = await call(base, proof(id, { iat: now() - 298, exp: now() + 2 }), "/api/stream");
    assert.equal(res.status, 200);
    assert.equal(await res.text(), ": connected\n\n");
    assert.ok(Date.now() - opened < 5000);
  }, { ...options(), feed: true })));

test("a bad proof on the stream is a 401, never the 503 that means the stream is unavailable", () =>
  limited({ owner: "read" }, () => withServer(async ({ base }) => {
    const id = await connected(base);
    assert.equal((await call(base, proof(id, { iat: now() - 400 }), "/api/stream")).status, 401);
  }, { ...options(), feed: true })));

test("a proof can't write even a usage event, use MCP, or make a connection", () =>
  limited({ owner: "read" }, () => withServer(async ({ base }) => {
    const id = await connected(base);
    for (const path of ["/api/events", "/api/memories", "/mcp"])
      assert.equal((await call(base, proof(id), path, { method: "POST", body: "[]" })).status, 403, path);
    assert.equal((await connect(base, proof(id))).status, 403, "a connection");
  }, options())));

test("Open WebUI's token, which stands for whoever its JWT names, connects nothing", () =>
  withServer(async ({ base }) => {
    const db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    try {
      await db.query("insert into client_token (token_hash, account, client) select $1, id, 'open-webui' from account where name = $2", [hashToken("webui-token"), other.name]);
      await db.query("insert into client_limit (account, client) select id, 'open-webui' from account where name = $1", [other.name]);
      assert.equal((await connect(base, "webui-token")).status, 403);
    } finally {
      await db.query("delete from client_limit where client = 'open-webui'");
      await db.query("delete from client_token where token_hash = $1", [hashToken("webui-token")]);
      await db.end();
    }
  }, options()));

test("an open stream ends once its connection is, or its token is revoked", { timeout: 8000 }, () =>
  limited({ owner: "read" }, () => withServer(async ({ base }) => {
    const id = await connected(base);
    const byProof = await call(base, proof(id), "/api/stream"), byToken = await call(base, clientToken.token, "/api/stream");
    await call(base, clientToken.token, `/api/dashboard-connections/${id}`, { method: "DELETE" });
    assert.match(await byProof.text(), /^: connected/);
    const db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    const revoke = (at: string) => db.query(`update client_token set revoked_at = ${at} where token_hash = $1`, [hashToken(clientToken.token)]);
    try {
      await revoke("now()");
      assert.match(await byToken.text(), /^: connected/);
    } finally {
      await revoke("null");
      await db.end();
    }
  }, { ...options(), feed: true, streamPingMs: 50 })));

test("a connection can't be live without a key, and its key is 32 bytes", () =>
  withTx(ownerUrl, async (db) => {
    const live = (key: string) => db.query(`insert into dashboard_connection (token_hash, public_key) values ($1, ${key})`, [hashToken(clientToken.token)]);
    await db.query("savepoint s");
    await assert.rejects(live("null"), /dashboard_connection_keyed/);
    await db.query("rollback to s");
    await assert.rejects(live("'\\x00'::bytea"), /public_key/);
    await db.query("rollback to s");
    await db.query("insert into dashboard_connection (token_hash, ended_at) values ($1, now())", [hashToken(clientToken.token)]);
  }));

test("without a dashboard set, proofs and connections don't exist", () =>
  withServer(async ({ base }) => {
    assert.equal((await connect(base, clientToken.token)).status, 404);
    assert.equal((await call(base, proof(ID), "/api/memories")).status, 401);
  }));
