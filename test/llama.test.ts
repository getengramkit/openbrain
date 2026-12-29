import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { LlamaEmbedder, OllamaEmbedder, embedderFromEnv, sectionEmbedderFromEnv } from "../src/embeddings.ts";

// Needs no database: a stand-in llama-server. /tokenize gives one token per character, wrapped in [CLS]=101 and
// [SEP]=102 as nomic-embed-text's tokenizer does; /v1/embeddings answers each input with [its length, first token]
// and lists the answers in reverse, so a client that ignores `index` gets them in the wrong order.
async function fakeLlama(delayMs = 0) {
  const requests: { path: string; body: any; auth?: string }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      requests.push({ path: req.url!, body, auth: req.headers.authorization });
      let out: unknown;
      if (req.url === "/tokenize") {
        out = { tokens: [101, ...[...body.content].map((c: string) => c.charCodeAt(0)), 102] };
      } else {
        const data = (body.input as number[][]).map((t, index) => ({ index, embedding: [t.length, t[0]] }));
        out = { data: data.reverse() };
      }
      setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out)), delayMs);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => (server.closeAllConnections(), server.close()),
  };
}

test("documents and queries get nomic's task prefixes and come back in input order", async () => {
  const llama = await fakeLlama();
  try {
    const embedder = new LlamaEmbedder(llama.url, "nomic-embed-text");
    assert.deepEqual(await embedder.embed(["a", "bcd"], "document"), [[20, 101], [22, 101]]);
    await embedder.embed(["q"], "query");
    const tokenized = llama.requests.filter((r) => r.path === "/tokenize").map((r) => r.body);
    assert.deepEqual(tokenized.map((b) => b.content), ["search_document: a", "search_document: bcd", "search_query: q"]);
    assert.ok(tokenized.every((b) => b.add_special === true));
  } finally {
    llama.close();
  }
});

test("an input over the token limit keeps [CLS], its first tokens and [SEP], as Ollama's truncation does", async () => {
  const llama = await fakeLlama();
  try {
    const embedder = new LlamaEmbedder(llama.url, "plain", undefined, 6);
    await embedder.embed(["abcdefgh", "abcd"]);
    const sent = llama.requests.find((r) => r.path === "/v1/embeddings")!.body.input;
    const codes = (s: string) => [...s].map((c) => c.charCodeAt(0));
    assert.deepEqual(sent, [[101, ...codes("abcd"), 102], [101, ...codes("abcd"), 102]]);
  } finally {
    llama.close();
  }
});

test("a search query gives up on a slow llama-server sooner than background document embedding does", async () => {
  const llama = await fakeLlama(200);
  try {
    const embedder = new LlamaEmbedder(llama.url, "plain", { query: 100, document: 2_000 });
    await assert.rejects(embedder.embed(["slow"], "query"), { name: "TimeoutError" });
    assert.equal((await embedder.embed(["slow"], "document")).length, 1);
  } finally {
    llama.close();
  }
});

test("with LLAMA_EMBED_KEY set, every request to llama-server carries it as a bearer token; without it, none does", async () => {
  const llama = await fakeLlama();
  try {
    await embedderFromEnv({ LLAMA_EMBED_URL: llama.url, LLAMA_EMBED_KEY: "k3y" })!.embed(["a"]);
    assert.deepEqual(llama.requests.map((r) => [r.path, r.auth]), [["/tokenize", "Bearer k3y"], ["/v1/embeddings", "Bearer k3y"]]);
    llama.requests.length = 0;
    await embedderFromEnv({ LLAMA_EMBED_URL: llama.url })!.embed(["a"]);
    assert.ok(llama.requests.length === 2 && llama.requests.every((r) => r.auth === undefined));
  } finally {
    llama.close();
  }
});

test("an empty embedding setting, as compose passes one that isn't set, counts as unset", () => {
  const env = { LLAMA_EMBED_URL: "", LLAMA_EMBED_KEY: "", SECTION_EMBED_URL: "", OLLAMA_URL: "http://ollama:11434" };
  assert.ok(embedderFromEnv(env) instanceof OllamaEmbedder);
  assert.ok(sectionEmbedderFromEnv(env) instanceof OllamaEmbedder);
});
