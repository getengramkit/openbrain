import { test } from "node:test";
import assert from "node:assert/strict";
import { embedPending, type Embedder, type Scope } from "../src/embeddings.ts";

// Needs no database: the queries below are answered from a list.
test("embedPending holds no database access while the embedder works, and embeds in small batches", async () => {
  const pending = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({ id: `id-${n}`, title: `t${n}`, content: `c${n}` }));
  let scopes = 0;
  const stored: string[] = [];
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("insert into memory_embedding")) {
        stored.push(params[0] as string);
        return { rows: [] };
      }
      const limit = params[1] as number;
      return { rows: pending.filter((p) => !stored.includes(p.id)).slice(0, limit) };
    },
  };
  const calls: number[] = [];
  const embedder: Embedder = {
    model: "fake",
    embed: async (texts) => {
      assert.equal(scopes, 0, "embedding ran inside a database scope");
      calls.push(texts.length);
      return texts.map(() => [1]);
    },
  };
  const scope: Scope = async (fn) => {
    scopes++;
    try {
      return await fn(db);
    } finally {
      scopes--;
    }
  };

  assert.equal(await embedPending(scope, embedder), 9);
  assert.deepEqual(calls, [4, 4, 1]);
  assert.equal(stored.length, 9);
});
