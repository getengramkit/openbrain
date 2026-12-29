import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import { Accounts } from "../src/accounts.ts";
import { appUrl, firstName, other, ownerUrl, webuiEmails, withTx } from "./helpers.ts";

const run = promisify(execFile);
const account = (...args: string[]) =>
  run(process.execPath, ["scripts/account.ts", ...args], { env: { ...process.env, OPENBRAIN_OWNER_URL: ownerUrl } });

// The script commits, so this test cleans up the client tokens it makes for the second person.
test("client tokens are minted per client, replaced per client, and revoked alone", async () => {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  const accounts = new Accounts(db);
  const client = async (t: string) => (await accounts.byToken(t))?.client ?? null;
  try {
    const a = await account("token", other.name, "--client", "tool-a");
    assert.match(a.stdout, /^[0-9a-f]{64}\n$/, "only the token goes to stdout, so it can be piped");
    assert.match(a.stderr, /tool-a/);
    const tokenA = a.stdout.trim();
    const tokenB = (await account("token", other.name, "--client", "tool-b")).stdout.trim();
    assert.equal(await client(tokenA), "tool-a");
    assert.equal(await client(tokenB), "tool-b");

    const tokenA2 = (await account("token", other.name, "--client", "tool-a")).stdout.trim();
    assert.equal(await client(tokenA), null, "minting again for a client replaces its old token");
    assert.equal(await client(tokenA2), "tool-a");
    assert.equal(await client(tokenB), "tool-b", "other clients keep working");

    await account("revoke", other.name, "--client", "tool-b");
    assert.equal(await client(tokenB), null);
    assert.equal(await client(tokenA2), "tool-a");
    assert.equal((await accounts.byToken(other.token))?.id, other.id, "the person's own token keeps working");

    await assert.rejects(account("revoke", other.name, "--client", "no-such-tool"), /no live token/);
    await assert.rejects(account("token", other.name, "--client", "Bad Name"), /client names/i);
  } finally {
    await db.query(`delete from client_token where account = $1`, [other.id]);
    await db.end();
  }
});

// The script commits, so this test puts back the second person's Open WebUI email from helpers.ts.
test("an Open WebUI email is set lowercased, kept to one person, and cleared", async () => {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  const accounts = new Accounts(db);
  try {
    const set = await account("webui-email", other.name, "Bob@Example.TEST");
    assert.match(set.stdout, /bob@example\.test/);
    assert.equal((await accounts.byWebuiEmail("bob@example.test"))?.id, other.id);

    await assert.rejects(account("webui-email", firstName, "bob@example.test"), /already has bob@example\.test/);
    assert.equal((await accounts.byWebuiEmail(webuiEmails.first))?.id, 1, "a refused change leaves the old email");
    await assert.rejects(account("webui-email", "household", "house@example.test"), /households/i);
    await assert.rejects(account("webui-email", other.name, "not-an-email"), /email/i);
    await assert.rejects(account("webui-email", other.name), /email/i);

    await account("webui-email", other.name, "--clear");
    assert.equal(await accounts.byWebuiEmail("bob@example.test"), null);
  } finally {
    await db.query(`update account set webui_email = $1 where id = $2`, [webuiEmails.other, other.id]);
    await db.end();
  }
});

// The script commits, so this test removes the agent account it adds.
test("an agent account is added with --agent and holds client tokens only", async () => {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  const accounts = new Accounts(db);
  try {
    assert.match((await account("add", "script-agent", "--agent")).stdout, /Added agent script-agent/);
    const minted = (await account("token", "script-agent", "--client", "chat-model")).stdout.trim();
    const signedIn = await accounts.byToken(minted);
    assert.equal(signedIn?.name, "script-agent");
    assert.equal(signedIn?.client, "chat-model");
    await assert.rejects(account("token", "script-agent"), /client token/i);
  } finally {
    await db.query(`delete from client_token where account = (select id from account where name = 'script-agent')`);
    await db.query(`delete from account where name = 'script-agent'`);
    await db.end();
  }
});

// The script commits, so this test removes the app account it adds.
test("an app account is added with --app, holds client tokens only, and leaves room for its end users", async () => {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  const accounts = new Accounts(db);
  try {
    assert.match((await account("add", "script-app", "--app")).stdout, /Added app script-app/);
    const minted = (await account("token", "script-app", "--client", "dev-key")).stdout.trim();
    const signedIn = await accounts.byToken(minted);
    assert.equal(signedIn?.kind, "app");
    assert.equal(signedIn?.client, "dev-key");
    await assert.rejects(account("token", "script-app"), /client token/i);
    await assert.rejects(account("add", "eu-77"), /eu-/, "end users' names are kept for end users");
    assert.match((await account("list")).stdout, /end_users/);

    // Accounts the script adds are numbered like end users, so the next end user doesn't collide with them.
    await withTx(appUrl, async (app) => {
      await app.query("select set_config('openbrain.viewer', $1, true)", [String(signedIn!.id)]);
      assert.equal((await app.query(`select created from create_end_user('first-customer')`)).rows[0].created, true);
    });
  } finally {
    await db.query(`delete from client_token where account = (select id from account where name = 'script-app')`);
    await db.query(`delete from account where name = 'script-app'`);
    await db.end();
  }
});

// The script commits, so this test deletes the space and the household it makes.
test("shared spaces are made, listed, filled, relabelled and emptied with the account script", async () => {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  const members = async (space: string) =>
    (await db.query(`select array(select a.name from space_member s join account a on a.id = s.member
                     where s.space = (select id from account where name = $1) order by a.name collate "C") as m`, [space])).rows[0].m;
  try {
    assert.match((await account("space", "add", "script-space", other.name, "Script", "space")).stdout, /Added space script-space/);
    const made = (await db.query(`select label, manager, kind from account where name = 'script-space'`)).rows[0];
    assert.deepEqual(made, { label: "Script space", manager: String(other.id), kind: "space" });
    assert.deepEqual(await members("script-space"), [other.name]);

    assert.match((await account("space", "members", "script-space", firstName)).stdout, new RegExp(`${other.name}.*${firstName}|${firstName}.*${other.name}`, "s"));
    assert.deepEqual(await members("script-space"), [other.name, firstName].sort());
    assert.match((await account("space", "members", "script-space")).stdout, new RegExp(firstName));

    await account("space", "rename", "script-space", "Renamed", "by", "script");
    assert.equal((await db.query(`select label from account where name = 'script-space'`)).rows[0].label, "Renamed by script");
    await account("space", "manager", "script-space", firstName);
    assert.equal((await db.query(`select m.name from account s join account m on m.id = s.manager where s.name = 'script-space'`)).rows[0].name, firstName);
    await account("space", "manager", "script-space", other.name);
    await account("space", "remove-member", "script-space", firstName);
    assert.deepEqual(await members("script-space"), [other.name]);
    await assert.rejects(account("space", "remove-member", "script-space", other.name), /manager/);
    assert.match((await account("space", "list")).stdout, /script-space[\s\S]*Renamed by script/);

    await assert.rejects(account("space", "add", "Bad Name", other.name), /name/);
    await assert.rejects(account("space", "add", "script-space-2", "household"), /person/);
    await assert.rejects(account("space", "members", "nowhere"), /no space named nowhere/);
    await assert.rejects(account("token", "script-space", "--client", "tool"), /spaces cannot hold tokens/i);

    // A household made with --household takes in every person, as the household does.
    await account("add", "script-house", "--household");
    const people = (await db.query(`select name from account where kind = 'person' order by name collate "C"`)).rows.map((r) => r.name);
    assert.deepEqual(await members("script-house"), people);
  } finally {
    await db.query(`delete from account where name in ('script-space', 'script-house')`);
    await db.end();
  }
});
