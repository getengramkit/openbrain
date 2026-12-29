import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { Accounts } from "../src/accounts.ts";
import { createHandler } from "../src/http.ts";

// Needs no database: a request line that isn't a URL is refused before anything else runs.
test("a request path that isn't a URL, such as //[, is a 400 and the server keeps answering", async () => {
  const db = { query: async () => ({ rows: [{ "?column?": 1 }] }) };
  const server = createServer(createHandler({ accounts: new Accounts(db as never), open: (async () => {}) as never }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    for (const path of ["//", "//["]) {
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1", () => socket.end(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
        let data = "";
        socket.on("data", (d) => (data += d)).on("end", () => resolve(data)).on("error", reject);
      });
      assert.match(reply, /^HTTP\/1\.1 400 /, path);
    }
    assert.equal((await fetch(`http://127.0.0.1:${port}/readyz`)).status, 200);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
