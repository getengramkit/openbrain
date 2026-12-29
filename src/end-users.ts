// The end users of the signed-in app account: the people using a developer's app, each with a private space of its
// own (db/migrations/*_end_users.sql). Queries run as the app, so they only ever reach that app's end users.
import { InvalidMemory, type Queryable } from "./memory.ts";

// Printable ASCII without spaces, as the database checks: user ids, emails, auth0|..., UUIDs.
export const END_USER_ID = /^[!-~]{1,128}$/;
export const END_USER_HEADER = "x-end-user";
const MAX_PAGE = 1000;
const DEFAULT_PAGE = 100;

export type EndUser = { id: string; account: string; disabled: boolean; createdAt: Date };

const toEndUser = (r: any): EndUser => ({ id: r.external_id, account: r.name, disabled: r.disabled_at !== null, createdAt: r.created_at });
const COLUMNS = "external_id, name, disabled_at, created_at";

export function checkEndUserId(id: unknown): string {
  if (typeof id !== "string" || !END_USER_ID.test(id)) throw new InvalidMemory("id: 1 to 128 printable ASCII characters, no spaces");
  return id;
}

export class EndUsers {
  db: Queryable;
  constructor(db: Queryable) {
    this.db = db;
  }

  /** Creates the end user, or finds it when it exists; created says which. One insert, so thousands are quick. */
  async create(id: unknown): Promise<{ endUser: EndUser; created: boolean }> {
    const { rows: [made] } = await this.db.query(`select account_id, created from create_end_user($1)`, [checkEndUserId(id)]);
    // A second statement: the first's snapshot was taken before the function inserted the row.
    const { rows: [r] } = await this.db.query(`select ${COLUMNS} from account where id = $1`, [made.account_id]);
    return { endUser: toEndUser(r), created: made.created };
  }

  /** A page in id order (byte order, so it is the same everywhere), after the id `after` when given. */
  async list({ after, limit = DEFAULT_PAGE }: { after?: string; limit?: number } = {}): Promise<{ endUsers: EndUser[]; next: string | null }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) throw new InvalidMemory(`limit: a whole number from 1 to ${MAX_PAGE}`);
    const { rows } = await this.db.query(
      `select ${COLUMNS} from account where app = viewer() and ($1::text is null or external_id collate "C" > $1)
       order by external_id collate "C" limit $2`,
      [after ?? null, limit],
    );
    const endUsers = rows.map(toEndUser);
    return { endUsers, next: endUsers.length === limit ? endUsers.at(-1)!.id : null };
  }

  /** The end user, or null when the app has none with that id. */
  async get(id: string): Promise<EndUser | null> {
    const { rows: [r] } = await this.db.query(`select ${COLUMNS} from account where app = viewer() and external_id = $1`, [checkEndUserId(id)]);
    return r ? toEndUser(r) : null;
  }

  /** Everything the end user stored (db/migrations/*_erase_end_users.sql), or null when the app has none with that id. */
  async export(id: string): Promise<object | null> {
    return (await this.db.query(`select export_end_user($1) as data`, [checkEndUserId(id)])).rows[0].data;
  }

  /** Erases the end user and everything it stored; its account's name, or null when the app has none with that id. */
  async erase(id: string): Promise<string | null> {
    return (await this.db.query(`select erase_end_user($1) as name`, [checkEndUserId(id)])).rows[0].name;
  }

  /** Disables the end user (or enables it again); null when the app has none with that id. */
  async setDisabled(id: string, disabled: boolean): Promise<EndUser | null> {
    const { rows } = await this.db.query(`select set_end_user_disabled($1, $2) as found`, [checkEndUserId(id), disabled]);
    if (!rows[0]?.found) return null;
    const { rows: [r] } = await this.db.query(`select ${COLUMNS} from account where app = viewer() and external_id = $1`, [id]);
    return toEndUser(r);
  }
}
