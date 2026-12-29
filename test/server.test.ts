import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { appUrl, ownerUrl } from "./helpers.ts";

// OpenBrain's own process, started as it runs, to show that a database connection dropping while idle in its pool
// doesn't end it.
const freePort = async () => {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
};

test("the server survives an idle database connection dropping, and keeps answering", { timeout: 30_000 }, async () => {
  const app = `obtest-${crypto.randomUUID()}`;
  const db = new URL(appUrl);
  db.searchParams.set("application_name", app);
  const port = await freePort();
  const child = spawn(process.execPath, ["src/server.ts"], {
    env: { PATH: process.env.PATH, DATABASE_URL: db.href, PORT: String(port), HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "", exited = false;
  child.stderr.on("data", (c) => (stderr += c));
  child.on("exit", () => (exited = true));
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (c) => String(c).includes("listening") && resolve());
      child.on("exit", () => reject(new Error(`the server stopped while starting:\n${stderr}`)));
    });
    const base = `http://127.0.0.1:${port}`;
    // The readiness probe asks the database, which leaves the pool holding an idle connection to drop.
    assert.equal((await fetch(`${base}/readyz`)).status, 200);
    const { rowCount } = await owner.query("select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1", [app]);
    assert.ok(rowCount! > 0, "the server held an idle database connection");
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(exited, false, `the server is still running; it wrote:\n${stderr}`);
    assert.equal((await fetch(`${base}/readyz`)).status, 200, "a new connection replaces the dropped one");
    assert.match(stderr, /idle database connection failed: 57P01/);
  } finally {
    child.kill();
    await owner.end();
  }
});
