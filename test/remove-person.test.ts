import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import { Accounts, hashToken } from "../src/accounts.ts";
import { ownerUrl, withTx } from "./helpers.ts";

// Removing a person from the brain: the brain owner takes them out of every shared space, the household included, and
// takes over the spaces they managed; their tokens and sign-ins end, and they can't be added to a space again. Their
// account and everything they wrote stay where it is.

const FIRST = 1;
const as = (db: pg.Client, id: number) => db.query("select set_config('openbrain.viewer', $1, true)", [String(id)]);

async function person(db: pg.Client, name: string) {
  const { rows } = await db.query(
    `insert into account (name, kind, token_hash, password_hash, webui_email) values ($1, 'person', $2, 'x', $3) returning id`,
    [name, hashToken(`${name}-token`), `${name}@example.test`],
  );
  const id = Number(rows[0].id);
  await db.query(`insert into client_token (token_hash, account, client) values ($1, $2, 'hosted')`, [hashToken(`${name}-hosted`), id]);
  return id;
}

async function refuses(db: pg.Client, run: () => Promise<unknown>, pattern: RegExp, message?: string) {
  await db.query("savepoint refused");
  await assert.rejects(run(), pattern, message);
  await db.query("rollback to savepoint refused");
}

const spacesOf = async (db: pg.Client, id: number) =>
  (await db.query(`select a.name from space_member s join account a on a.id = s.space where s.member = $1 order by a.name`, [id])).rows.map((r) => r.name);

test("removing a person takes them out of every space, gives their spaces to the brain owner, and ends their sign-ins", () =>
  withTx(ownerUrl, async (db) => {
    const carol = await person(db, "carol"), dave = await person(db, "dave");
    await as(db, carol);
    await db.query(`select create_space('garden', 'The garden', array['dave'])`);
    const { rows: [planted] } = await db.query(
      `insert into memory (title, content, kind, source, owner) values ('Seed swap', 'Saturday', 'fact', 'test', (select id from account where name = 'garden')) returning id`);
    assert.deepEqual(await spacesOf(db, carol), ["garden", "household"]);

    await as(db, FIRST);
    await db.query(`select remove_person('carol')`);

    assert.deepEqual(await spacesOf(db, carol), [], "out of every space, the household included");
    const { rows: [garden] } = await db.query(`select (select name from account m where m.id = g.manager) as manager from account g where name = 'garden'`);
    assert.equal(garden.manager, "owner", "the brain owner takes over the spaces they managed");
    assert.deepEqual(await spacesOf(db, FIRST), ["garden", "household"], "and joins them");
    assert.deepEqual(await spacesOf(db, dave), ["garden", "household"], "the other members stay");
    assert.equal((await db.query(`select count(*)::int as n from memory where id = $1`, [planted.id])).rows[0].n, 1, "what they wrote stays");

    const accounts = new Accounts(db);
    assert.equal(await accounts.byToken("carol-token"), null, "their own token stops");
    assert.equal(await accounts.byToken("carol-hosted"), null, "and every client token");
    assert.equal(await accounts.forLogin({ name: "carol" }), null, "and the dashboard password");
    assert.equal(await accounts.byWebuiEmail("carol@example.test"), null, "and Open WebUI");
    assert.ok(!(await accounts.people()).some((p) => p.name === "carol"), "they are no longer one of the brain's people");
    assert.ok((await accounts.byToken("dave-hosted")) !== null, "no one else's tokens change");

    await refuses(db, () => db.query(`select add_space_member('garden', 'carol')`), /no person named carol/, "they can't be added back");
    await refuses(db, () => db.query(`select create_space('shed', 'Shed', array['carol'])`), /no person named carol/);
    await refuses(db, () => db.query(`insert into space_member (space, member) select id, $1 from account where name = 'garden'`, [carol]),
      /only people/, "not even by the database owner");
    await db.query(`insert into account (name, kind, label) values ('cabin', 'household', 'Cabin')`);
    assert.deepEqual(await spacesOf(db, carol), [], "a new household doesn't take them in");
    assert.deepEqual(await spacesOf(db, dave), ["cabin", "garden", "household"]);
  }));

test("only the brain owner removes a person, never themselves, and only once", () =>
  withTx(ownerUrl, async (db) => {
    const carol = await person(db, "carol");
    await person(db, "dave");
    await as(db, carol);
    await refuses(db, () => db.query(`select remove_person('dave')`), /only the brain owner/);
    await as(db, FIRST);
    await refuses(db, () => db.query(`select remove_person('owner')`), /brain owner can't be removed/);
    await refuses(db, () => db.query(`select remove_person('household')`), /no person named household/);
    await db.query(`select remove_person('carol')`);
    await refuses(db, () => db.query(`select remove_person('carol')`), /no person named carol/);
    await db.query("set local role openbrain_app");
    await refuses(db, () => db.query(`select remove_person('dave')`), /permission denied/, "the app never removes people");
  }));

// The script commits, so this test deletes the person it makes.
test("account remove takes a person out of the brain", async () => {
  const run = promisify(execFile);
  const account = (...args: string[]) =>
    run(process.execPath, ["scripts/account.ts", ...args], { env: { ...process.env, OPENBRAIN_OWNER_URL: ownerUrl } });
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  try {
    await account("add", "zed-removed");
    const token = (await account("token", "zed-removed", "--client", "hosted")).stdout.trim();
    const accounts = new Accounts(db);
    assert.equal((await accounts.byToken(token))?.name, "zed-removed");
    const removed = await account("remove", "zed-removed");
    assert.match(removed.stdout, /Removed zed-removed/);
    assert.equal(await accounts.byToken(token), null);
    await assert.rejects(account("token", "zed-removed", "--client", "hosted"), /removed/, "a removed person gets no new token");
    await assert.rejects(account("remove", "zed-removed"), /no person named zed-removed/);
    assert.match((await account("list")).stdout, /zed-removed/, "the account stays, listed");
  } finally {
    await db.query(`delete from client_token where account = (select id from account where name = 'zed-removed')`);
    await db.query(`delete from account where name = 'zed-removed'`);
    await db.end();
  }
});
