// Shared spaces (db/migrations/*_spaces.sql): spaces people make, name, label and fill with members from the brain's
// people, and the household. The database decides who may do what, as the signed-in account; this turns its refusals
// into errors the caller is shown.
import { z } from "zod";
import { Conflict, Forbidden, InvalidMemory, NotFound, type Queryable } from "./memory.ts";

export type Space = {
  name: string;
  label: string | null;
  // personal: the account's own space; household: the space every person is in; space: one a person made.
  kind: "personal" | "household" | "space";
  // own (the personal space), manager (made it), member, or admin (the brain owner, managing a space they aren't in).
  role: "own" | "manager" | "member" | "admin";
  manager: string | null;
  members: string[];
  archived: boolean;
  canManage: boolean;
  // Its current memories, for a space the account reads; null for one the brain owner manages without being in it.
  memories: number | null;
};

const toSpace = (r: any): Space => ({
  name: r.name,
  label: r.label,
  kind: r.kind,
  role: r.role,
  manager: r.manager,
  members: r.members,
  archived: r.archived,
  canManage: r.can_manage,
  memories: r.memories,
});

const Name = z.string().trim().regex(/^[a-z][a-z0-9_-]{0,31}$/, "lowercase letters, digits, _ and -, starting with a letter");
const Label = z.string().trim().min(1).max(100);
export const NewSpace = z.object({ name: Name, label: Label, members: z.array(z.string().trim().toLowerCase()).max(100).default([]) });

function parse<T extends z.ZodType>(schema: T, input: unknown, field?: string): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new InvalidMemory(result.error.issues.map((i) => `${[field, ...i.path].filter((p) => p !== undefined).join(".") || "input"}: ${i.message}`).join("; "));
  }
  return result.data;
}

// The database's refusals, by SQLSTATE; their messages are written for the caller (the space functions raise them).
function refusal(e: any): Error {
  switch (e?.code) {
    case "22023": return new InvalidMemory(e.message);
    case "42501": return new Forbidden(e.message);
    case "P0002": return new NotFound(e.message);
    // Another request took the name between create_space's check and its insert.
    case "23505": return new Conflict(e.constraint === "account_name_key" ? "name: that name is taken" : e.message);
    case "55000": return new Conflict(e.message);
    default: return e;
  }
}

export class Spaces {
  db: Queryable;
  constructor(db: Queryable) {
    this.db = db;
  }

  private async call(sql: string, params: unknown[]) {
    try {
      return await this.db.query(sql, params);
    } catch (e) {
      throw refusal(e);
    }
  }

  /** The signed-in account's own space, then the shared spaces it is in or manages, by name. */
  async list(): Promise<Space[]> {
    return (await this.db.query(`select * from my_spaces()`)).rows.map(toSpace);
  }

  async get(name: string): Promise<Space> {
    const { rows: [r] } = await this.db.query(`select * from my_spaces() where name = $1`, [name]);
    if (!r) throw new NotFound(`no space named ${name}`);
    return toSpace(r);
  }

  /** Makes a space the signed-in person manages, with them and the people named in it. */
  async create(input: unknown): Promise<Space> {
    const { name, label, members } = parse(NewSpace, input);
    await this.call(`select create_space($1, $2, $3)`, [name, label, members]);
    return this.get(name);
  }

  async relabel(name: string, label: unknown): Promise<Space> {
    await this.call(`select relabel_space($1, $2)`, [name, parse(Label, label, "label")]);
    return this.get(name);
  }

  async addMember(name: string, person: unknown): Promise<Space> {
    await this.call(`select add_space_member($1, $2)`, [name, parse(Name, person, "name")]);
    return this.get(name);
  }

  /** Removes a member, or the signed-in person leaves; a person who left no longer sees the space. */
  async removeMember(name: string, person: string): Promise<void> {
    await this.call(`select remove_space_member($1, $2)`, [name, person]);
  }

  // Hands the space to another of its members.
  async setManager(name: string, person: unknown): Promise<Space> {
    await this.call(`select set_space_manager($1, $2)`, [name, person]);
    return this.get(name);
  }

  async archive(name: string, archived: boolean): Promise<Space> {
    await this.call(`select archive_space($1, $2)`, [name, archived]);
    return this.get(name);
  }

  /** Deletes a space that holds no memories. */
  async delete(name: string): Promise<void> {
    await this.call(`select delete_space($1)`, [name]);
  }
}
