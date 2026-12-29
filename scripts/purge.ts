// Deletes one memory, or one document, from the brain for a removal request. A memory goes with every version of its
// history, their vectors and the events that name it (db/migrations/20261228000001_purge_memory.sql); a document with its
// sections and their vectors. Runs as the database owner, which the app never is.
//   node scripts/purge.ts <memory-or-document-id>... [--match <phrase>]...
//                     any version's id finds the whole history; ids the brain doesn't have are skipped, so the ids
//                     of every version can be given, as when a purge is run again after restoring an older backup
//                     that lacks the later ones; each --match also deletes the events (searches) whose text holds it
// Prints one line of JSON, {"ids": [...], "embeddings": n, "events": n}: what was deleted, never its text. Ids the
// brain doesn't have print none. Then rewrites the tables (VACUUM FULL) and checkpoints, so the deleted rows don't
// linger in their free space or in the write-ahead log.
// Connects to OPENBRAIN_OWNER_URL, else the compose database on localhost:5433.
import pg from "pg";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const USAGE = "usage: node scripts/purge.ts <memory-or-document-id>... [--match <phrase>]...";

const args = process.argv.slice(2);
const ids: string[] = [];
const phrases: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--match" && args[i + 1]) phrases.push(args[++i]!);
  else if (ID.test(args[i]!)) ids.push(args[i]!);
  else {
    console.error(`purge takes memory ids or document ids. ${USAGE}`);
    process.exit(2);
  }
}
if (!ids.length) {
  console.error(`purge takes memory ids or document ids. ${USAGE}`);
  process.exit(2);
}

const db = new pg.Client({
  connectionString: process.env.OPENBRAIN_OWNER_URL ?? `postgres://postgres:${process.env.POSTGRES_PASSWORD}@localhost:5433/openbrain`,
});
await db.connect();
try {
  const purged = { ids: [] as string[], embeddings: 0, events: 0 };
  for (const id of ids) {
    if (purged.ids.includes(id)) continue;
    const { rows: [{ one }] } = await db.query("select purge_memory($1, $2) as one", [id, phrases]);
    purged.ids.push(...one.ids);
    purged.embeddings += one.embeddings;
    purged.events += one.events;
    const { rows: [vectors] } = await db.query("select count(*)::int as n from section_embedding e join document_section s on s.id = e.section where s.document = $1", [id]);
    if ((await db.query("delete from document where id = $1", [id])).rowCount) {
      purged.ids.push(id);
      purged.embeddings += vectors.n;
    }
  }
  purged.ids.sort();
  if (purged.ids.length) {
    await db.query("vacuum full memory, memory_embedding, event, document, document_section, section_embedding");
    await db.query("checkpoint");
  }
  console.log(JSON.stringify(purged));
} finally {
  await db.end();
}
