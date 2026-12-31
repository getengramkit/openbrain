import pg from "pg";
import { randomInt } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import { Memories } from "../src/memory.ts";
import { createHandler } from "../src/http.ts";
import { MemoryFeed } from "../src/stream.ts";
import { Events } from "../src/events.ts";
import { hashPassword } from "../src/auth.ts";
import { Accounts, asViewer as signIn, hashToken, type Open } from "../src/accounts.ts";

const host = process.env.TEST_DB_HOST ?? "127.0.0.1:5433";

export const appUrl = `postgres://openbrain_app:${process.env.APP_DB_PASSWORD}@${host}/openbrain_test`;
export const ownerUrl = `postgres://postgres:${process.env.POSTGRES_PASSWORD}@${host}/openbrain_test`;

// Runs fn inside a transaction that is always rolled back, so tests leave no rows behind.
// Memories cannot be deleted, so this is the only way to keep the test database clean.
// Every connection starts signed in as account 1, the first person; tests about accounts switch it.
export async function withTx<T>(url: string, fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    await db.query("begin");
    await db.query("select set_config('openbrain.viewer', '1', true)");
    return await fn(db);
  } finally {
    await db.query("rollback").catch(() => {});
    await db.end();
  }
}

const DIGITS = "0123456789", UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ", ALPHANUMERIC = DIGITS + UPPER + UPPER.toLowerCase();
const random = (length: number, from = ALPHANUMERIC) => Array.from({ length }, () => from[randomInt(from.length)]).join("");
const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const pem = (type: string, body: string) => `-----BEGIN ${type}-----\n${body}\n-----END ${type}-----`;

// Made-up credentials in the shapes the scanner knows, new on every run.
const made = {
  githubToken: `ghp_${random(36)}`,
  awsKey: `AKIA${random(16, DIGITS + UPPER)}`,
  anthropicKey: `sk-ant-api03-${random(28)}`,
  privateKey: pem("OPENSSH PRIVATE KEY", random(20)),
  jwt: `${base64url({ alg: "HS256" })}.${base64url({ sub: random(10) })}.${random(43)}`,
  // No character twice, so its entropy is always well above what the scanner asks for.
  highEntropy: [...ALPHANUMERIC].sort(() => randomInt(2) - 0.5).slice(0, 33).join("") + "-aA1",
};
export const fake = {
  githubToken: () => made.githubToken,
  awsKey: () => made.awsKey,
  anthropicKey: () => made.anthropicKey,
  privateKey: () => made.privateKey,
  jwt: () => made.jwt,
  highEntropy: () => made.highEntropy,
};

// Test accounts, committed once (accounts are not immutable; memories written as them roll back):
// account 1 is the first person (named "owner" by the migration), account 3 a second person.
export const token = "test-token";
export const password = "correct horse battery";
export const firstName = "owner";
export const other = { id: 3, name: "other-person", token: "other-token", password: "another horse battery" };
// A client token for the first person, as `npm run account -- token owner --client test-client` makes.
export const clientToken = { token: "test-client-token", client: "test-client" };
// Open WebUI signs in with one client token (the first person's) and names each user by email in a JWT.
export const webuiToken = "test-openwebui-token";
export const webuiEmails = { first: "owner@example.test", other: "other@example.test" };
// An agent account (a chat model with its own memories), signed in with a client token, as
// `npm run account -- add <name> --agent` then `token <name> --client <client>` make.
export const agent = { id: 4, name: "test-agent", token: "test-agent-token", client: "test-agent-client" };
// App accounts (a developer's key, which acts for the end users it creates), signed in with a client token, as
// `npm run account -- add <name> --app` then `token <name> --client <client>` make. Two, so one can be shown
// not to reach the other's end users. The first also has a token whose client is named open-webui.
export const apps = {
  first: { id: 5, name: "test-app", token: "test-app-token", client: "test-app-client", webuiToken: "test-app-openwebui-token" },
  second: { id: 6, name: "test-app-2", token: "test-app-2-token", client: "test-app-2-client" },
};
{
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  await db.query(`update account set token_hash = $1, password_hash = $2 where id = 1`, [hashToken(token), hashPassword(password)]);
  await db.query(
    `insert into account (id, name, kind, token_hash, password_hash) values ($1, $2, 'person', $3, $4)
     on conflict (id) do update set token_hash = excluded.token_hash, password_hash = excluded.password_hash`,
    [other.id, other.name, hashToken(other.token), hashPassword(other.password)],
  );
  await db.query(`insert into client_token (token_hash, account, client) values ($1, 1, $2) on conflict do nothing`, [
    hashToken(clientToken.token),
    clientToken.client,
  ]);
  await db.query(`insert into client_token (token_hash, account, client) values ($1, 1, 'open-webui') on conflict do nothing`, [hashToken(webuiToken)]);
  await db.query(`insert into account (id, name, kind) values ($1, $2, 'agent') on conflict (id) do nothing`, [agent.id, agent.name]);
  await db.query(`insert into client_token (token_hash, account, client) values ($1, $2, $3) on conflict do nothing`, [
    hashToken(agent.token),
    agent.id,
    agent.client,
  ]);
  await db.query(`update account set webui_email = $1 where id = 1`, [webuiEmails.first]);
  await db.query(`update account set webui_email = $1 where id = $2`, [webuiEmails.other, other.id]);
  for (const app of Object.values(apps)) {
    await db.query(`insert into account (id, name, kind) values ($1, $2, 'app') on conflict (id) do nothing`, [app.id, app.name]);
    await db.query(`insert into client_token (token_hash, account, client) values ($1, $2, $3) on conflict do nothing`, [
      hashToken(app.token),
      app.id,
      app.client,
    ]);
  }
  await db.query(`insert into client_token (token_hash, account, client) values ($1, $2, 'open-webui') on conflict do nothing`, [hashToken(apps.first.webuiToken), apps.first.id]);
  // The accounts above take fixed ids; new accounts (end users a test creates) are numbered after them. Their rows roll
  // back but the numbers they took don't, so this also keeps a long-lived test database from running out of them.
  await db.query(`select setval('account_id_seq', (select max(id) from account))`);
  await db.end();
}

type Served = { base: string; store: Memories; events: Events; db: pg.Client };

// Serves the real handler over a transaction that is rolled back afterwards. Each request runs as its
// signed-in account, then the connection goes back to account 1 for the test's own store calls.
export const withServer = (fn: (s: Served) => Promise<void>, options: { auth?: boolean; publicUrl?: string; openWebuiJwtSecret?: string; taskHosts?: string[]; dashboard?: Parameters<typeof createHandler>[0]["dashboard"]; feed?: boolean; streamPingMs?: number; committing?: () => Promise<void> } = {}) =>
  withTx(appUrl, async (db) => {
    const store = new Memories(db);
    const events = new Events(db);
    const asViewer = (id: number, tokenHash?: string | null) => signIn(db, id, tokenHash);
    // A savepoint stands in for the request's own transaction, so a refused write rolls back only that request.
    const request: Open = async (viewer, run, tokenHash) => {
      await db.query("savepoint request");
      await asViewer(viewer, tokenHash);
      try {
        const result = await run(db);
        await options.committing?.();
        await db.query("release savepoint request");
        return result;
      } catch (e) {
        await db.query("rollback to savepoint request");
        throw e;
      } finally {
        await asViewer(1);
      }
    };
    // A request whose client has gone can outlast the test; these are awaited before the transaction rolls back and
    // the connection closes.
    const finishing = new Set<Promise<unknown>>();
    const open: Open = (viewer, run, tokenHash) => {
      const done = request(viewer, run, tokenHash);
      finishing.add(done);
      done.then(() => finishing.delete(done), () => finishing.delete(done));
      return done;
    };
    const auth = options.auth === false ? undefined : { sessionSecret: "test-session-secret" };
    const server = createServer(createHandler({ accounts: new Accounts(db), open, auth, publicUrl: options.publicUrl, openWebuiJwtSecret: options.openWebuiJwtSecret, taskHosts: options.taskHosts, dashboard: options.dashboard, streamPingMs: options.streamPingMs, feed: options.feed ? new MemoryFeed(appUrl) : undefined }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      await fn({ base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, store, events, db });
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await Promise.allSettled(finishing);
    }
  });

// Logs in through the real form (as the first person unless told otherwise) and returns the session cookie.
export async function login(base: string, as = { name: firstName, password }): Promise<string> {
  const res = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
    body: new URLSearchParams({ name: as.name, password: as.password }),
  });
  const cookie = res.headers.get("set-cookie");
  if (res.status !== 303 || !cookie) throw new Error(`login failed: ${res.status}`);
  return cookie.split(";")[0]!;
}

// Submits a dashboard form as a logged-in browser on the same origin would.
export const postForm = (base: string, path: string, cookie: string, fields: Record<string, string>, origin = base) =>
  fetch(base + path, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin },
    body: new URLSearchParams(fields),
  });
