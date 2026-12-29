import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { OllamaEmbedder } from "../src/embeddings.ts";

// Needs no database: a stand-in Ollama that answers after a set delay.
async function slowOllama(delayMs: number) {
  const server = createServer((_req, res) => {
    setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ embeddings: [[1, 2, 3]] })), delayMs);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => (server.closeAllConnections(), server.close()) };
}

test("a search query gives up on a slow Ollama sooner than background document embedding does", async () => {
  const ollama = await slowOllama(400);
  try {
    const embedder = new OllamaEmbedder(ollama.url, "nomic-embed-text", { query: 100, document: 2_000 });
    await assert.rejects(embedder.embed(["slow"], "query"), { name: "TimeoutError" });
    assert.deepEqual(await embedder.embed(["slow"], "document"), [[1, 2, 3]]);
  } finally {
    ollama.close();
  }
});

test("by default a query waits 2 seconds and a document batch 5 minutes", () => {
  const embedder = new OllamaEmbedder("http://ollama", "nomic-embed-text");
  assert.deepEqual(embedder.timeoutMs, { query: 2_000, document: 300_000 });
});
