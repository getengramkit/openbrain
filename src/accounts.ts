// The people who use this brain, and the per-request database session that tells Postgres who is asking.
// Row-level security (db/migrations/*_accounts.sql, *_spaces.sql) keeps each person to their own memories and the
// shared spaces they are in.
import { createHash } from "node:crypto";
import type pg from "pg";
import type { Queryable } from "./memory.ts";

export type Account = { id: number; name: string; kind: "person" | "household" | "space" | "agent" | "app" | "end_user" };

export type Login = { account: Account; passwordHash: string };

// Account ids are bigints, which pg reads as text; every id is well within a number's exact range.
const withId = <T extends { id: unknown }>(row: T | undefined) => (row ? { ...row, id: Number(row.id) } : null);

// Tokens are stored only as their SHA-256, so a database dump holds no usable token.
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export class Accounts {
  db: Queryable;
  constructor(db: Queryable) {
    this.db = db;
  }

  /**
   * The account a bearer token belongs to: a person's own token (client null), or a live client token of a
   * person, an agent (a chat model's own memory) or an app (a developer's key). Households cannot sign in; people
   * reach them through their own tokens. End users cannot either; their app acts for them. Nor can a person removed
   * from the brain.
   */
  async byToken(token: string): Promise<(Account & { client: string | null }) | null> {
    if (!token) return null;
    const { rows } = await this.db.query(
      `select id, name, kind, null::text as client from account where token_hash = $1 and kind = 'person' and removed_at is null
       union all
       select a.id, a.name, a.kind, t.client from client_token t join account a on a.id = t.account
       where t.token_hash = $1 and t.revoked_at is null and a.kind in ('person', 'agent', 'app') and a.removed_at is null`,
      [hashToken(token)],
    );
    return withId(rows[0]);
  }

  /** A person who may sign in to the dashboard and their password hash: by name to log in, by id for a session. */
  async forLogin(who: { name: string } | { id: number }): Promise<Login | null> {
    const [column, value] = "name" in who ? ["name", who.name.trim().toLowerCase()] : ["id", who.id];
    const { rows } = await this.db.query(
      `select id, name, kind, password_hash from account where ${column} = $1 and kind = 'person' and password_hash is not null and removed_at is null`,
      [value],
    );
    const r = rows[0];
    return r ? { account: { id: Number(r.id), name: r.name, kind: r.kind }, passwordHash: r.password_hash } : null;
  }

  async byName(name: string): Promise<Account | null> {
    const { rows } = await this.db.query(`select id, name, kind from account where name = $1`, [name]);
    return withId(rows[0] as Account | undefined);
  }

  /** The person who signs in to Open WebUI with this email, whatever its case. */
  async byWebuiEmail(email: string): Promise<Account | null> {
    const { rows } = await this.db.query(`select id, name, kind from account where webui_email = $1 and kind = 'person' and removed_at is null`, [
      email.trim().toLowerCase(),
    ]);
    return withId(rows[0] as Account | undefined);
  }

  /** The app's end user with this id, whether it is disabled, or null when the app has none. */
  async endUser(app: number, id: string): Promise<(Account & { disabled: boolean }) | null> {
    const { rows } = await this.db.query(
      `select id, name, kind, disabled_at is not null as disabled from account where app = $1 and external_id = $2`,
      [app, id],
    );
    return withId(rows[0]);
  }

  /** End users with memories that have no vector for the model (created since, when given), for the embedder. */
  async endUsersToEmbed(model: string, since: Date | null): Promise<number[]> {
    return (await this.db.query(`select end_users_to_embed($1, $2) as id`, [model, since])).rows.map((r) => Number(r.id));
  }

  /** The people in the brain, without those removed from it. */
  async people(): Promise<Account[]> {
    return (await this.db.query(`select id, name, kind from account where kind = 'person' and removed_at is null order by id`)).rows.map((r) => withId(r)!) as Account[];
  }
}

/**
 * Runs fn with database access scoped to one account: what Postgres lets that account see and write. tokenHash is the
 * token that signed the request in, whose limits (db/migrations/*_token_limits.sql) narrow that further.
 */
export type Open = <T>(viewer: number, fn: (db: Queryable) => Promise<T>, tokenHash?: string | null) => Promise<T>;

export const asViewer = (db: Queryable, viewer: number, tokenHash?: string | null) =>
  db.query("select set_config('openbrain.viewer', $1, true), set_config('openbrain.token', $2, true)", [String(viewer), tokenHash ?? ""]);

/** A transaction per call on a pooled connection; the viewer setting ends with the transaction. */
export const poolOpen = (pool: pg.Pool): Open => async (viewer, fn, tokenHash) => {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await asViewer(client, viewer, tokenHash);
    const result = await fn(client);
    // Postgres answers a commit with ROLLBACK, not an error, when a query failed in the transaction and its error was caught.
    const { command } = await client.query("commit");
    if (command !== "COMMIT") throw new Error("transaction not committed: a query in it had failed");
    return result;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
};
