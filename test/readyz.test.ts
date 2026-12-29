import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Accounts } from "../src/accounts.ts";
import { createHandler } from "../src/http.ts";

// Needs no database: the probe only cares whether a query comes back.
test("/readyz is 200 while the database answers, and 503 when it errors or hangs", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const handlerFor = (db: { query: () => Promise<unknown> }) => {
    const server = createServer(createHandler({ accounts: new Accounts(db as never), open: (async () => {}) as never }));
    return new Promise<{ base: string; close: () => void }>((resolve) =>
      server.listen(0, "127.0.0.1", () =>
        resolve({ base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => (server.closeAllConnections(), server.close()) }),
      ),
    );
  };
  const reasons = [];
  for (const [db, status] of [
    [{ query: async () => ({ rows: [{ "?column?": 1 }] }) }, 200],
    [{ query: async () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" })) }, 503],
    [{ query: () => new Promise<never>(() => {}) }, 503],
  ] as const) {
    const { base, close } = await handlerFor(db);
    try {
      const started = Date.now();
      assert.equal((await fetch(`${base}/readyz`)).status, status);
      assert.ok(Date.now() - started < 3000, "answers within the probe's 2 s limit");
      if (status === 503) reasons.push(warn.mock.calls.at(-1)!.arguments[0]);
    } finally {
      close();
    }
  }
  // Said by the error's class and code, never its message.
  assert.equal(reasons[0], "not ready: Error ECONNREFUSED");
  assert.equal(reasons[1], "not ready: TimeoutError");
});
