import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { poolOpen } from "../src/accounts.ts";
import { appUrl } from "./helpers.ts";

test("work whose transaction Postgres rolled back is an error, even when the failed query's own error was swallowed", async () => {
  const pool = new pg.Pool({ connectionString: appUrl, max: 1 });
  try {
    const open = poolOpen(pool);
    await assert.rejects(open(1, async (db) => {
      await db.query("select 1/0").catch(() => {});
      return "stored";
    }), /not committed/);
    assert.equal(await open(1, async () => "stored"), "stored");
  } finally {
    await pool.end();
  }
});
