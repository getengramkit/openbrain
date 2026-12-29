import { test } from "node:test";
import assert from "node:assert/strict";
import { Accounts, hashToken } from "../src/accounts.ts";
import { appUrl, ownerUrl, withTx } from "./helpers.ts";

// Account ids are bigints, so a brain holds as many accounts (people, apps, end users) as anyone will make.

test("no column, function or sequence in the schema is capped at a smallint", () =>
  withTx(ownerUrl, async (db) => {
    const columns = await db.query(
      `select table_name || '.' || column_name as name from information_schema.columns
       where table_schema = 'public' and data_type in ('smallint', 'integer') and table_name <> 'schema_migrations'`,
    );
    assert.deepEqual(columns.rows, []);
    const functions = await db.query(
      `select p.oid::regprocedure::text as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public'
         -- An extension's own functions (pg_trgm's) are its business, not this schema's.
         and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
         and (p.prorettype = 'int2'::regtype or 'int2'::regtype = any (p.proargtypes)
         or 'int2'::regtype = any (coalesce(p.proallargtypes, '{}')))`,
    );
    assert.deepEqual(functions.rows, []);
    const sequences = await db.query(`select sequencename, data_type::text from pg_sequences where schemaname = 'public'`);
    assert.ok(sequences.rows.every((s) => s.data_type === "bigint"), JSON.stringify(sequences.rows));
  }));

test("an account numbered past a smallint and past an integer signs in and keeps its memories to itself", () =>
  withTx(ownerUrl, async (owner) => {
    for (const id of [40_000, 3_000_000_000]) {
      await owner.query(`insert into account (id, name, kind, token_hash) values ($1, $2, 'person', $3)`, [id, `wide-${id}`, hashToken(`wide-${id}-token`)]);
    }
    // The app role, inside the owner's transaction, so the rows above are visible and roll back with it.
    await owner.query("set local role openbrain_app");
    const signedIn = await new Accounts(owner).byToken("wide-3000000000-token");
    assert.equal(signedIn?.id, 3_000_000_000, "the id is a number, not a string");
    await owner.query("select set_config('openbrain.viewer', '3000000000', true)");
    const { rows: [m] } = await owner.query(`insert into memory (title, content, kind, source) values ('Wide', 'An account past 2^31.', 'fact', 'test') returning id, owner, author`);
    assert.equal(String(m.owner), "3000000000");
    assert.equal(String(m.author), "3000000000");
    await owner.query("select set_config('openbrain.viewer', '40000', true)");
    assert.equal((await owner.query(`select count(*)::int as n from memory where id = $1`, [m.id])).rows[0].n, 0);
  }));

test("account ids from the database are numbers in every lookup", () =>
  withTx(appUrl, async (db) => {
    const accounts = new Accounts(db);
    for (const a of [(await accounts.forLogin({ id: 1 }))?.account, await accounts.byName("household"), ...(await accounts.people())]) {
      assert.equal(typeof a?.id, "number", JSON.stringify(a));
    }
  }));
