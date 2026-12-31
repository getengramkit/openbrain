// A dashboard on another site can show a person their memories without holding a token of theirs. DASHBOARD_ORIGIN names
// it. The person connects it once, with a token that only reads and a public key whose private half the dashboard's page
// holds: the brain records that connection and its key (db/migrations/*_dashboard_connection*.sql), as SSH records an
// authorized key. After that the page signs short proofs with its key and sends one where a token would go. A proof is a
// compact JWS signed with Ed25519: its header names the connection (kid), and its claims are iat, exp and aud, the origin
// of the brain it is for (PUBLIC_URL's), so a proof sent to another address is no use here. The brain fetches nothing and
// trusts no other key: only the key a connection was made with opens it.
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type { Account } from "./accounts.ts";
import type { Queryable } from "./memory.ts";

const TYPE = "dashboard-proof+jwt";
// Clock skew allowed between the dashboard's browser and this host, and the longest a proof may be good for.
const LEEWAY_S = 30;
const MAX_LIFE_S = 300;
// An Ed25519 public key's DER prefix (SubjectPublicKeyInfo); the 32 raw bytes follow it.
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Why a proof cannot be trusted; the message is safe to show the caller. */
export class InvalidProof extends Error {}

/** Whether a bearer is shaped as a proof: three dotted parts, which no token of this brain's has. */
export const isProof = (bearer: string) => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(bearer);

/** A raw Ed25519 public key from its unpadded base64url, as a JWK's x carries it; null when it is anything else. */
export function publicKeyOf(text: unknown): Buffer | null {
  if (typeof text !== "string" || !/^[\w-]{43}$/.test(text)) return null;
  const key = Buffer.from(text, "base64url");
  return key.length === 32 && key.toString("base64url") === text ? key : null;
}

const keyObject = (raw: Buffer) => createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: "der", type: "spki" });

function decode(part: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function signedBy(input: string, signature: string, key: KeyObject): boolean {
  try {
    return verify(null, Buffer.from(input), key, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

export type Proven<T> = { id: string; connection: T; expires: number };

/**
 * The connection a proof is for, once it is signed with that connection's key, is for audience (this brain's origin), and
 * its times check out. live gives a connection that is live, with its key, or null. The header is read first only to name
 * the connection; nothing the proof claims is believed until its signature is checked with that connection's key.
 */
export async function verifyProof<T extends { publicKey: KeyObject }>(jwt: string, live: (id: string) => Promise<T | null>, audience: string, now = Date.now() / 1000): Promise<Proven<T>> {
  const [header, payload, signature] = jwt.split(".") as [string, string, string];
  const head = isProof(jwt) ? decode(header) : null;
  if (!head) throw new InvalidProof("this is not a dashboard's proof");
  if (head.alg !== "EdDSA" || head.typ !== TYPE || head.crit !== undefined) throw new InvalidProof("this proof is not signed as a dashboard's proofs are");
  if (typeof head.kid !== "string" || !UUID.test(head.kid)) throw new InvalidProof("this proof names no connection");
  const connection = await live(head.kid);
  if (!connection) throw new InvalidProof("this dashboard isn't connected to this brain any more; connect it again");
  if (!signedBy(`${header}.${payload}`, signature, connection.publicKey)) throw new InvalidProof("this proof's signature is wrong");
  const { iat, exp, aud } = decode(payload) ?? {};
  if (typeof iat !== "number" || typeof exp !== "number" || exp < iat) throw new InvalidProof("this proof's times are missing or out of order");
  if (exp - iat > MAX_LIFE_S) throw new InvalidProof("this proof is good for too long");
  if (exp + LEEWAY_S < now) throw new InvalidProof("this proof has expired; if it is new, check this brain's clock");
  if (iat - LEEWAY_S > now) throw new InvalidProof("this proof is from the future; check this brain's clock");
  if (typeof aud !== "string") throw new InvalidProof("this proof names no brain it is for (aud)");
  if (aud !== audience) throw new InvalidProof(`this proof is for ${aud.slice(0, 200)}, not this brain (${audience})`);
  return { id: head.kid, connection, expires: exp };
}

export type Connected = { account: Account & { client: string }; tokenHash: string; publicKey: KeyObject };

/** The connections people have made between their tokens and dashboards' keys. */
export class DashboardConnections {
  private db: Queryable;
  constructor(db: Queryable) {
    this.db = db;
  }

  /** Whether the token can't write anywhere. */
  async onlyReads(tokenHash: string): Promise<boolean> {
    return (await this.db.query("select token_only_reads($1) as only", [tokenHash])).rows[0].only;
  }

  /** A new connection's id; null when the token may do more than read. */
  async make(tokenHash: string, publicKey: Buffer): Promise<string | null> {
    const { rows } = await this.db.query(
      `insert into dashboard_connection (token_hash, public_key) select $1, $2 where token_only_reads($1) returning id`, [tokenHash, publicKey]);
    return rows[0]?.id ?? null;
  }

  /** The account, token and key a live connection stands for, while its token is live and still only reads. */
  async live(id: string): Promise<Connected | null> {
    if (!UUID.test(id)) return null;
    const { rows } = await this.db.query(
      `select a.id, a.name, a.kind, t.client, t.token_hash, c.public_key from dashboard_connection c
       join client_token t on t.token_hash = c.token_hash join account a on a.id = t.account
       where c.id = $1 and c.ended_at is null and token_only_reads(c.token_hash)`, [id]);
    const r = rows[0];
    return r ? { account: { id: Number(r.id), name: r.name, kind: r.kind, client: r.client }, tokenHash: r.token_hash, publicKey: keyObject(r.public_key) } : null;
  }

  /** Ends a connection of this token's; false when it has no such live one. */
  async end(id: string, tokenHash: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `update dashboard_connection set ended_at = now() where id::text = $1 and token_hash = $2 and ended_at is null returning id`, [id, tokenHash]);
    return rows.length > 0;
  }
}

/** DASHBOARD_ORIGIN's dashboard, or undefined when it is unset. */
export function dashboardFromEnv(env: NodeJS.ProcessEnv): { origin: string } | undefined {
  const origin = env.DASHBOARD_ORIGIN?.trim();
  if (!origin) return undefined;
  if (!URL.canParse(origin) || new URL(origin).origin !== origin || !/^https:\/\/|^http:\/\/localhost(:|$)/.test(origin)) {
    throw new Error("DASHBOARD_ORIGIN must be an https origin, such as https://dashboard.example");
  }
  return { origin };
}
