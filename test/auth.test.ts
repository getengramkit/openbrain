import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { hashPassword, verifyPassword } from "../src/auth.ts";
import { withServer, login, other, ownerUrl, password, postForm, firstName } from "./helpers.ts";

const get = (url: string, cookie = "") => fetch(url, { redirect: "manual", headers: { cookie } });
const tryLogin = (base: string, pw: string, name = firstName) =>
  fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
    body: new URLSearchParams({ name, password: pw }),
  });

test("password hashes verify only the right password", () => {
  const hash = hashPassword("hunter2hunter2");
  assert.match(hash, /^scrypt:/);
  assert.equal(verifyPassword("hunter2hunter2", hash), true);
  assert.equal(verifyPassword("hunter3hunter3", hash), false);
  assert.equal(verifyPassword("x", "garbage"), false);
});

test("dashboard pages redirect to the login form without a session", () =>
  withServer(async ({ base }) => {
    for (const path of ["/", "/metrics", "/m/0193f5b2-7c4e-7a10-9d3b-2f6c8e1a4b5d"]) {
      const res = await get(base + path);
      assert.equal(res.status, 303, path);
      assert.equal(res.headers.get("location"), `/login?next=${encodeURIComponent(path)}`);
    }
    const form = await get(`${base}/login`);
    assert.equal(form.status, 200);
    assert.match(await form.text(), /type="password"/);
  }));

test("login sets a hardened session cookie that opens the dashboard", () =>
  withServer(async ({ base }) => {
    const res = await tryLogin(base, password);
    assert.equal(res.status, 303);
    const cookie = res.headers.get("set-cookie")!;
    for (const flag of ["HttpOnly", "SameSite=Strict", "Secure", "Path=/"]) assert.ok(cookie.includes(flag), flag);
    assert.equal((await get(`${base}/`, cookie.split(";")[0])).status, 200);
  }));

test("wrong passwords and tampered cookies are refused", () =>
  withServer(async ({ base }) => {
    assert.equal((await tryLogin(base, "wrong password")).status, 401);
    const cookie = await login(base);
    const tampered = cookie.slice(0, -2) + (cookie.endsWith("A") ? "BB" : "AA");
    assert.equal((await get(`${base}/`, tampered)).status, 303);
  }));

test("forms posted from another origin are refused", () =>
  withServer(async ({ base }) => {
    const cookie = await login(base);
    const res = await postForm(base, "/memories", cookie, { content: "x" }, "https://evil.example");
    assert.equal(res.status, 403);
  }));

test("forms posted from the public URL are accepted", () =>
  withServer(
    async ({ base }) => {
      const cookie = await login(base);
      const res = await postForm(base, "/memories", cookie, { content: "via tailscale" }, "https://atlas.example.ts.net");
      assert.equal(res.status, 303);
    },
    { publicUrl: "https://atlas.example.ts.net" },
  ));

// The app can't write accounts, so these commit as the database owner, then put the second person back as helpers.ts has them.
async function changingOther(change: string, fn: () => Promise<void>) {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  const { rows: [before] } = await db.query("select password_hash from account where id = $1", [other.id]);
  try {
    await db.query(`update account set ${change} where id = $1`, [other.id]);
    await fn();
  } finally {
    await db.query("update account set removed_at = null, password_hash = $2 where id = $1", [other.id, before.password_hash]);
    await db.end();
  }
}

test("a person removed from the brain is signed out of the dashboard", () =>
  withServer(async ({ base }) => {
    const cookie = await login(base, other);
    assert.equal((await get(`${base}/`, cookie)).status, 200);
    await changingOther("removed_at = now()", async () => assert.equal((await get(`${base}/`, cookie)).status, 303));
  }));

test("a new password signs out the sessions made with the old one, and no one else's", () =>
  withServer(async ({ base }) => {
    const cookie = await login(base, other), first = await login(base);
    await changingOther(`password_hash = '${hashPassword("a new horse battery")}'`, async () => {
      assert.equal((await get(`${base}/`, cookie)).status, 303);
      assert.equal((await get(`${base}/`, first)).status, 200);
      const again = await login(base, { name: other.name, password: "a new horse battery" });
      assert.equal((await get(`${base}/`, again)).status, 200);
    });
  }));

test("a cookie naming an account number too long to be one is refused like any other forgery", () =>
  withServer(async ({ base }) => {
    assert.equal((await get(`${base}/`, "ob_session=99999999999999999999.99999999999.x")).status, 303);
  }));

test("login goes on only to a path on this site, as a browser would read it", () =>
  withServer(async ({ base }) => {
    const goesTo = async (next: string) => {
      const res = await fetch(`${base}/login`, {
        method: "POST", redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
        body: new URLSearchParams({ name: firstName, password, next }),
      });
      assert.equal(res.status, 303, JSON.stringify(next));
      return res.headers.get("location")!;
    };
    for (const next of ["https://evil.example", "//evil.example", "/\\evil.example", "\\\\evil.example", "/\t/evil.example", "/\t\\evil.example", "/\n/evil.example", "/\r\n/evil.example", " //evil.example", "evil.example", ""]) {
      assert.equal(await goesTo(next), "/", JSON.stringify(next));
    }
    // Percent-encoded, a slash, backslash or tab stays part of the path.
    for (const next of ["/", "/metrics", "/?q=a%20b&tag=c", "/%5Cevil.example", "/%2F/evil.example", "/%09/evil.example"]) {
      const location = await goesTo(next);
      assert.equal(location, next);
      assert.equal(new URL(location, base).origin, base);
    }
  }));

test("logout ends the session", () =>
  withServer(async ({ base }) => {
    const cookie = await login(base);
    const res = await postForm(base, "/logout", cookie, {});
    assert.equal(res.status, 303);
    assert.match(res.headers.get("set-cookie")!, /Max-Age=0/);
  }));

test("repeated failures lock the login for a while", () =>
  withServer(async ({ base }) => {
    for (let i = 0; i < 10; i++) await tryLogin(base, "nope");
    assert.equal((await tryLogin(base, password)).status, 429);
  }));

test("without a configured password the dashboard explains how to set one", () =>
  withServer(
    async ({ base }) => {
      const res = await get(`${base}/`);
      assert.equal(res.status, 503);
      assert.match(await res.text(), /npm run account -- password/);
    },
    { auth: false },
  ));
