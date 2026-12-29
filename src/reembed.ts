// Embeds every current memory again with the configured embedder and compares the result with the stored vector,
// for each person (each sees their own memories and the shared spaces they are in). Run it before and after changing the
// embedding server, so search is shown to give the same answers.
//   npm run reembed                     check only: writes nothing, exits 1 if any vector is under the threshold
//   npm run reembed -- --apply          replace each vector under the threshold, and embed memories that have none
//   npm run reembed -- --apply --all    replace every vector (the decode and re-encode of the whole store)
//   --threshold 0.9999                  cosine under which a stored vector counts as drifted
// In the app's container: docker compose exec app node src/reembed.ts [--apply [--all]]
// Uses DATABASE_URL (the app role, as the server does) and LLAMA_EMBED_URL or OLLAMA_URL with EMBEDDING_MODEL.

import pg from "pg";
import { Accounts, poolOpen } from "./accounts.ts";
import { embedderFromEnv, reembed } from "./embeddings.ts";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const all = args.includes("--all");
const t = args.indexOf("--threshold");
const threshold = t >= 0 ? Number(args[t + 1]) : 0.9999;
if (all && !apply) throw new Error("--all needs --apply");
if (!(threshold > 0 && threshold <= 1)) throw new Error("--threshold must be in (0, 1]");

const embedder = embedderFromEnv(process.env);
if (!embedder) throw new Error("set LLAMA_EMBED_URL or OLLAMA_URL");
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const open = poolOpen(pool);
let drifted = 0;
try {
  console.log(`${apply ? (all ? "rewriting all" : "repairing") : "checking"} ${embedder.model} vectors via ${embedder.constructor.name}`);
  for (const person of await new Accounts(pool).people()) {
    const r = await reembed((fn) => open(person.id, fn), embedder, { apply, all, threshold });
    drifted += r.drifted.length;
    console.log(
      `${person.name}: checked ${r.checked}, min cosine ${r.minCosine.toFixed(7)}, under ${threshold}: ${r.drifted.length}, ` +
        `no vector: ${r.missing}, rewritten: ${r.rewritten}`,
    );
    for (const d of r.drifted.slice(0, 10)) console.log(`  ${d.id} ${d.cosine.toFixed(6)}`);
  }
} finally {
  await pool.end();
}
if (!apply && drifted) process.exitCode = 1;
