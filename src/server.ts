import { createServer } from "node:http";
import pg from "pg";
import { Accounts, poolOpen } from "./accounts.ts";
import { createHandler } from "./http.ts";
import { taskHostsFromEnv } from "./mcp.ts";
import { embedderFromEnv, embedPending, embedWhenNew, sectionEmbedderFromEnv } from "./embeddings.ts";
import { documentAllowanceFromEnv, Documents, embedSections, sectionLimitFromEnv } from "./documents.ts";
import { siteHostsFromEnv } from "./site-fetch.ts";
import { SiteReadings } from "./sites.ts";
import { Events, retentionFromEnv } from "./events.ts";
import { startSlack } from "./slack.ts";
import { MemoryFeed } from "./stream.ts";
import { dashboardFromEnv } from "./proofs.ts";
import { errorText, exitOnUncaught, logError, stop } from "./log.ts";

exitOnUncaught();

const required = (name: string) => {
  const value = process.env[name];
  if (!value) stop(`${name} is not set`);
  return value;
};

const env = process.env;
const pool = new pg.Pool({ connectionString: required("DATABASE_URL"), max: 10, connectionTimeoutMillis: 3000 });
// An idle connection that drops (a database restart, a failover) is removed from the pool and replaced on next use;
// without a listener its error would end the process. Only its code is logged: a database error's text can quote data.
pool.on("error", (e) => console.error(`idle database connection failed: ${(e as { code?: string }).code ?? e.constructor.name}`));
const accounts = new Accounts(pool);
const open = poolOpen(pool);
const embedder = embedderFromEnv(env);
const documentSectionLimit = sectionLimitFromEnv(env);
const documentAllowance = documentAllowanceFromEnv(env);
const sectionEmbedder = documentSectionLimit === 0 ? undefined : sectionEmbedderFromEnv(env);
const storeOptions = { embedder, minSimilarity: env.MIN_SIMILARITY ? Number(env.MIN_SIMILARITY) : undefined };
const auth = env.SESSION_SECRET ? { sessionSecret: env.SESSION_SECRET } : undefined;
if (!auth) console.warn("dashboard login disabled: set SESSION_SECRET, and give people passwords with npm run account");

const port = Number(env.PORT ?? 8787);
const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, "");
const feed = new MemoryFeed(required("DATABASE_URL"));
void feed.start();
// Trimmed, as Open WebUI trims its copy (FORWARD_USER_INFO_HEADER_JWT_SECRET).
const openWebuiJwtSecret = env.OPENWEBUI_JWT_SECRET?.trim() || undefined;
if (openWebuiJwtSecret) console.log("open-webui requests act as the person their X-OpenWebUI-User-Jwt names");
const dashboard = (() => {
  try {
    return dashboardFromEnv(env);
  } catch (e) {
    return stop(errorText(e));
  }
})();
if (dashboard) console.log(`${dashboard.origin} may show people's memories, where they have connected it`);
const readings = new SiteReadings({
  documentsOf: (db) => new Documents(db, embedder?.model, documentSectionLimit, documentAllowance), fetch: { hosts: siteHostsFromEnv(env) }, onPages: () => documentsChanged(),
});
const server = createServer(createHandler({ accounts, open, storeOptions, auth, publicUrl, feed, openWebuiJwtSecret, taskHosts: taskHostsFromEnv(env), dashboard, onDocuments: () => documentsChanged(), onSite: (scope, site) => void readings.start(scope, site), documentSectionLimit, documentAllowance }));
server.listen(port, env.HOST ?? "0.0.0.0", () => console.log(`openbrain listening on :${port}`));

if (env.SLACK_APP_TOKEN && env.SLACK_BOT_TOKEN) {
  (async () => {
    const owner = env.SLACK_ACCOUNT ? await accounts.byName(env.SLACK_ACCOUNT) : (await accounts.people())[0];
    if (!owner) throw new Error(`SLACK_ACCOUNT ${env.SLACK_ACCOUNT ?? "(first person)"} is not an account`);
    await startSlack(env.SLACK_APP_TOKEN!, env.SLACK_BOT_TOKEN!, { open, accountId: owner.id, storeOptions, publicUrl, channel: env.SLACK_CHANNEL || undefined });
  })().catch((e) => logError("slack capture could not connect", e));
}

// Embeds new memories in the background, once per person, since each person sees a different set: at start, then
// whenever the feed announces a new memory. Search falls back to keywords for anything not yet embedded. A brain can
// have thousands of end users, so only those with something to embed get a pass of their own.
const stopEmbedding = embedder
  ? embedWhenNew(feed, async (since) => {
      let n = 0;
      for (const person of await accounts.people()) n += await embedPending((fn) => open(person.id, fn), embedder, 4, since);
      for (const endUser of await accounts.endUsersToEmbed(embedder.model, since ?? null)) {
        n += await embedPending((fn) => open(endUser, fn), embedder, 4, since);
      }
      if (n) console.log(`embedded ${n} memories with ${embedder.model}`);
    })
  : () => {};

// Embeds documents' sections the same way, in passes of their own so that a big upload doesn't hold up memories.
// With a monthly allowance it looks every minute, so that sections waiting for the new month are indexed soon after it begins.
let documentsChanged = () => {};
const stopSections = sectionEmbedder
  ? embedWhenNew({ subscribe: (fn) => { documentsChanged = fn; return () => { documentsChanged = () => {}; }; } }, async () => {
      let n = 0;
      for (const person of await accounts.people()) n += await embedSections((fn) => open(person.id, fn), sectionEmbedder, documentAllowance);
      if (n) console.log(`embedded ${n} document sections with ${sectionEmbedder.model}`);
    }, documentAllowance === null ? {} : { sweepMs: 60_000 })
  : () => {};
 // Keeps the usage log within the retention limits set (EVENT_RETENTION_DAYS, QUERY_RETENTION_DAYS): at start, then daily.
// With neither set, every event is kept with its search text.
const retention = retentionFromEnv(env);
const expireEvents = () =>
  new Events(pool).expire(retention).then(
    ({ deleted, stripped }) => { if (deleted || stripped) console.log(`expired ${deleted} events and the search text of ${stripped}`); },
    (e) => logError("event expiry failed", e),
  );
const expiring = retention.keepDays === null && retention.queryDays === null ? undefined : setInterval(expireEvents, 86_400_000);
if (expiring) {
  void expireEvents();
  expiring.unref();
}

process.on("SIGTERM", () => {
  if (expiring) clearInterval(expiring);
  stopEmbedding();
  stopSections();
  readings.stop();
  server.close();
  void feed.stop();
  pool.end();
});
