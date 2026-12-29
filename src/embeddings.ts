import type { Queryable } from "./memory.ts";
import { errorText } from "./log.ts";

export type Purpose = "document" | "query";
export type Embedder = { model: string; embed(texts: string[], purpose?: Purpose): Promise<number[][]> };

// Some models are trained with task prefixes and score noticeably worse without them.
const PREFIXES: Record<string, Record<Purpose, string>> = {
  "nomic-embed-text": { document: "search_document: ", query: "search_query: " },
};

// How long to wait for Ollama, in ms. A search query is answered without its meaning match once this runs out;
// background document batches are slow on a CPU and just need to finish eventually.
const TIMEOUT_MS: Record<Purpose, number> = { query: 2_000, document: 300_000 };

// An embedding service's refusal. Its answer stays in the message, which is never logged (it can quote what was being
// embedded); the logs show the code, http_<status>.
export class EmbedderError extends Error {
  code: string;
  constructor(message: string, status: number) {
    super(message);
    this.code = `http_${status}`;
  }
}

export class OllamaEmbedder implements Embedder {
  url: string;
  model: string;
  timeoutMs: Record<Purpose, number>;
  constructor(url: string, model: string, timeoutMs: Record<Purpose, number> = TIMEOUT_MS) {
    this.url = url.replace(/\/$/, "");
    this.model = model;
    this.timeoutMs = timeoutMs;
  }

  async embed(texts: string[], purpose: Purpose = "document"): Promise<number[][]> {
    const prefix = PREFIXES[this.model.split(":")[0]!]?.[purpose] ?? "";
    const res = await fetch(`${this.url}/api/embed`, {
      method: "POST",
      body: JSON.stringify({ model: this.model, input: texts.map((t) => prefix + t), truncate: true }),
      signal: AbortSignal.timeout(this.timeoutMs[purpose]),
    });
    if (!res.ok) throw new EmbedderError(`ollama ${res.status}: ${await res.text()}`, res.status);
    return ((await res.json()) as { embeddings: number[][] }).embeddings;
  }
}

// llama-server refuses an input longer than the model's context instead of truncating it. Ollama truncates nomic-embed-text
// to 2048 tokens: [CLS], the first 2046 tokens, [SEP]. Doing the same here gives the vectors Ollama stored (checked
// on all 273 memories on 2026-12-15: cosine >= 0.9999994), so the switch needs no re-embedding.
const MAX_TOKENS = 2048;

export class LlamaEmbedder implements Embedder {
  url: string;
  model: string;
  timeoutMs: Record<Purpose, number>;
  maxTokens: number;
  apiKey?: string;
  // apiKey is for a llama-server started with --api-key: it is sent as a bearer token on every request.
  constructor(url: string, model: string, timeoutMs: Record<Purpose, number> = TIMEOUT_MS, maxTokens = MAX_TOKENS, apiKey?: string) {
    this.url = url.replace(/\/$/, "");
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.maxTokens = maxTokens;
    this.apiKey = apiKey;
  }

  private async post(path: string, body: unknown, signal: AbortSignal): Promise<any> {
    const headers = this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : undefined;
    const res = await fetch(`${this.url}${path}`, { method: "POST", headers, body: JSON.stringify(body), signal });
    if (!res.ok) throw new EmbedderError(`llama-server ${path} ${res.status}: ${await res.text()}`, res.status);
    return res.json();
  }

  async embed(texts: string[], purpose: Purpose = "document"): Promise<number[][]> {
    const prefix = PREFIXES[this.model.split(":")[0]!]?.[purpose] ?? "";
    const signal = AbortSignal.timeout(this.timeoutMs[purpose]);
    const input = await Promise.all(
      texts.map(async (t) => {
        const { tokens } = (await this.post("/tokenize", { content: prefix + t, add_special: true }, signal)) as { tokens: number[] };
        return tokens.length <= this.maxTokens ? tokens : [tokens[0]!, ...tokens.slice(1, this.maxTokens - 1), tokens.at(-1)!];
      }),
    );
    const { data } = (await this.post("/v1/embeddings", { input }, signal)) as { data: { index: number; embedding: number[] }[] };
    return data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
  }
}

// The server's and scripts' embedder. EMBEDDING_MODEL names the stored vectors, so it stays "nomic-embed-text" when the
// server behind it changes. LLAMA_EMBED_URL (a llama-server started with --embeddings) wins over OLLAMA_URL;
// LLAMA_EMBED_KEY is its --api-key, when it has one.
export function embedderFromEnv(env: Record<string, string | undefined>): Embedder | undefined {
  const model = env.EMBEDDING_MODEL ?? "nomic-embed-text";
  if (env.LLAMA_EMBED_URL) return new LlamaEmbedder(env.LLAMA_EMBED_URL, model, TIMEOUT_MS, MAX_TOKENS, env.LLAMA_EMBED_KEY || undefined);
  if (env.OLLAMA_URL) return new OllamaEmbedder(env.OLLAMA_URL, model);
  return undefined;
}

// The embedder for documents' sections. An upload can be thousands of them, so SECTION_EMBED_URL (a llama-server running
// the same model) keeps that work off an embedder other brains or searches wait for. Unset, the usual one does both.
export const sectionEmbedderFromEnv = (env: Record<string, string | undefined>): Embedder | undefined =>
  env.SECTION_EMBED_URL ? new LlamaEmbedder(env.SECTION_EMBED_URL, env.EMBEDDING_MODEL ?? "nomic-embed-text") : embedderFromEnv(env);

export const toVector = (v: number[]) => `[${v.join(",")}]`;

// Runs fn with database access, in a transaction that ends when fn does.
export type Scope = <T>(fn: (db: Queryable) => Promise<T>) => Promise<T>;

// Embeds every current memory (not superseded, not a retraction) that has no vector for the embedder's model,
// a few at a time. Each batch reads and writes in its own scope, so none is open while the embedder works.
// With since, only memories created from then on are looked at, through the created_at index, so the pass costs
// nothing like a scan of the whole brain. Returns how many.
export async function embedPending(scope: Scope, embedder: Embedder, batch = 4, since?: Date): Promise<number> {
  let total = 0;
  for (;;) {
    const { rows } = await scope((db) =>
      db.query(
        `select m.id, m.title, m.content from current_memory m
         where not exists (select 1 from memory_embedding e where e.memory_id = m.id and e.model = $1)
           and ($3::timestamptz is null or m.created_at >= $3)
         order by m.created_at, m.id limit $2`,
        [embedder.model, batch, since ?? null],
      ),
    );
    if (rows.length === 0) return total;
    const vectors = await embedder.embed(rows.map((r) => `${r.title}\n\n${r.content}`), "document");
    await scope(async (db) => {
      for (const [i, r] of rows.entries()) {
        await db.query(
          `insert into memory_embedding (memory_id, model, embedding) values ($1, $2, $3::vector) on conflict do nothing`,
          [r.id, embedder.model, toVector(vectors[i]!)],
        );
      }
    });
    total += rows.length;
    if (rows.length < batch) return total;
  }
}

export type ReembedReport = {
  checked: number; // current memories that had a vector for the embedder's model
  missing: number; // current memories with none (embedded too when applying)
  minCosine: number; // lowest similarity between a stored vector and the embedder's vector for the same text
  drifted: { id: string; cosine: number }[]; // stored vectors under the threshold
  rewritten: number;
};

const cosine = (a: number[], b: number[]) => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; na += a[i]! ** 2; nb += b[i]! ** 2; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
};

// Embeds every current memory again and compares it with the vector stored for the embedder's model, so a change of
// embedding server can be shown not to move search. With apply, each stored vector under threshold (every one, with
// all) is replaced in the same transaction that removes the old one, so search never sees a memory without one, and
// memories with no vector are embedded. Without apply nothing is written.
export async function reembed(
  scope: Scope,
  embedder: Embedder,
  { apply = false, all = false, threshold = 0.9999, batch = 8 } = {},
): Promise<ReembedReport> {
  const report: ReembedReport = { checked: 0, missing: 0, minCosine: 1, drifted: [], rewritten: 0 };
  // The page cursor keeps created_at as text: a JS Date drops the microseconds, and the cursor would never move on.
  let after: [string, string] | null = null;
  for (;;) {
    const page: { id: string; title: string; content: string; created_at: string; stored: string }[] = await scope(
      async (db) =>
        (await db.query(
          `select m.id, m.title, m.content, m.created_at::text created_at, e.embedding::text stored
           from current_memory m join memory_embedding e on e.memory_id = m.id and e.model = $1
           where $2::timestamptz is null or (m.created_at, m.id) > ($2::timestamptz, $3::uuid)
           order by m.created_at, m.id limit $4`,
          [embedder.model, after?.[0] ?? null, after?.[1] ?? null, batch],
        )).rows,
    );
    if (page.length === 0) break;
    const vectors = await embedder.embed(page.map((r) => `${r.title}\n\n${r.content}`), "document");
    const replace: [string, number[]][] = [];
    for (const [i, r] of page.entries()) {
      const c = cosine(vectors[i]!, JSON.parse(r.stored));
      report.checked++;
      report.minCosine = Math.min(report.minCosine, c);
      if (c < threshold) report.drifted.push({ id: r.id, cosine: c });
      if (apply && (all || c < threshold)) replace.push([r.id, vectors[i]!]);
    }
    if (replace.length) {
      await scope(async (db) => {
        for (const [id, v] of replace) {
          await db.query(`delete from memory_embedding where memory_id = $1 and model = $2`, [id, embedder.model]);
          await db.query(`insert into memory_embedding (memory_id, model, embedding) values ($1, $2, $3::vector)`, [id, embedder.model, toVector(v)]);
        }
      });
      report.rewritten += replace.length;
    }
    const last = page.at(-1)!;
    after = [last.created_at, last.id];
    if (page.length < batch) break;
  }
  const { rows } = await scope((db) =>
    db.query(
      `select count(*)::int n from current_memory m
       where not exists (select 1 from memory_embedding e where e.memory_id = m.id and e.model = $1)`,
      [embedder.model],
    ),
  );
  report.missing = rows[0].n;
  if (apply && report.missing) await embedPending(scope, embedder);
  return report;
}

// Runs embedAll (one pass over what is pending) at start, when a new memory is announced, and on the rare sweep,
// so an idle brain does no scanning. A pass for a new memory gets since: a minute before the last good pass began,
// so it reads only recent memories (a minute covers a write that committed a little after it began). Start, sweep
// and retry passes get none and look at everything. Memories announced during a pass get one more pass after it;
// a pass that fails is retried after retryMs. The sweep catches announcements missed while the feed reconnected.
// Returns stop.
export function embedWhenNew(
  feed: { subscribe(fn: () => void): () => void },
  embedAll: (since?: Date) => Promise<void>,
  { retryMs = 60_000, sweepMs = 3_600_000, warn = console.warn }: { retryMs?: number; sweepMs?: number; warn?: (m: string) => void } = {},
): () => void {
  let running = false, again = false, stopped = false;
  let retry: NodeJS.Timeout | undefined;
  let lastGood: number | undefined;
  const pass = async (recent = false): Promise<void> => {
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    clearTimeout(retry);
    const began = Date.now();
    try {
      await embedAll(recent && lastGood !== undefined ? new Date(lastGood - 60_000) : undefined);
      lastGood = began;
    } catch (e) {
      warn(`embedding failed, will retry: ${errorText(e)}`);
      retry = setTimeout(() => void pass(), retryMs);
    } finally {
      running = false;
    }
    if (again) { again = false; await pass(true); }
  };
  const unsubscribe = feed.subscribe(() => void pass(true));
  const sweep = setInterval(() => void pass(), sweepMs);
  void pass();
  return () => {
    stopped = true;
    unsubscribe();
    clearInterval(sweep);
    clearTimeout(retry);
  };
}
