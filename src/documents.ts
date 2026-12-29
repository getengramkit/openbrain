// Documents: files people add for reference, split into sections that search finds by their words and their meaning
// (db/migrations/*_documents.sql). The brain owner turns them on; until then none are added or found.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { z } from "zod";
import { toVector, type Embedder, type Scope } from "./embeddings.ts";
import { AllowanceUsedUp, Conflict, Forbidden, InvalidMemory, NotFound, type Queryable } from "./memory.ts";
import { findSecrets } from "./secrets.ts";

export const MAX_SECTION = 2400;
// How close in meaning a section must be to the question. Of the values measured on 2026-12-27, the lowest
// that gave every unrelated question no answer.
export const MIN_SECTION_SIMILARITY = 0.65;
const MAX_SECTIONS = 3;
const MAX_PASSAGE = 320;
const DEFAULT_MODEL = "nomic-embed-text";
const MARKDOWN = /\.(md|markdown)$/i;

export type Part = { heading: string; body: string };
export type Document = { id: string; space: string; path: string; title: string; addedBy: string; sections: number; createdAt: Date; updatedAt: Date; canChange: boolean };
/** url is the page's address, for a page of a linked site. */
export type FoundSection = { id: string; document: string; space: string; path: string; url?: string; title: string; heading: string; passage: string };
export type Section = Omit<FoundSection, "passage"> & { body: string };
export type AddResult = { path: string; result: "added" | "replaced" | "unchanged" | "refused"; sections?: number; reason?: string };
export type DocumentSettings = { on: boolean; canChange: boolean; documents: number; sections: number; waiting: number; limit: number | null; allowance: Allowance | null };
/** The units of docs work used this calendar month (UTC) of those allowed, and the date the count starts again. */
export type Allowance = { used: number; limit: number; resets: string };

const Name = z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const NewDocuments = z.object({
  space: Name.optional(),
  files: z.array(z.object({ path: z.string(), content: z.string() })).min(1).max(100),
});
const Page = z.object({ space: Name.optional(), after: z.uuid().optional(), limit: z.number().int().min(1).max(200).default(100), q: z.string().trim().max(200).optional() });
const Search = z.object({ query: z.string().trim().min(1).max(500), space: Name.optional() });

function parse<T extends z.ZodType>(schema: T, input: unknown, field?: string): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw new InvalidMemory(result.error.issues.map((i) => `${[field, ...i.path].filter((p) => p !== undefined).join(".") || "input"}: ${i.message}`).join("; "));
  return result.data;
}

/** A file's title and its sections: split at headings, then between paragraphs, then by length, to MAX_SECTION characters. */
export function splitDocument(path: string, content: string): { title: string; sections: Part[] } {
  let text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const markdown = MARKDOWN.test(path);
  let title = "";
  const front = markdown && text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (front) {
    title = front[1]!.match(/^title:(.*)$/m)?.[1]!.trim().replace(/^(["'])(.*)\1$/, "$2") ?? "";
    text = text.slice(front[0].length);
  }
  const sections: Part[] = [];
  let heading = "", lines: string[] = [], fence = "";
  const close = () => {
    for (const body of pieces(lines.join("\n"))) sections.push({ heading, body });
    lines = [];
  };
  for (const line of text.split("\n")) {
    const mark = markdown && line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (mark) {
      if (!fence) fence = mark[1]!;
      else if (mark[1]!.startsWith(fence) && !mark[2]!.trim()) fence = "";
    }
    const h = markdown && !fence && line.match(/^ {0,3}#{1,6}[ \t]+(.*)$/);
    if (!h) { lines.push(line); continue; }
    close();
    heading = withoutClosingMarks(h[1]!.trimEnd()).slice(0, 300);
    title ||= heading;
  }
  close();
  return { title: (title || posix.basename(path)).slice(0, 300), sections };
}

// A heading can be closed with more marks: ## Setup ##. Stepped through, since a pattern for it takes far longer on a long line.
function withoutClosingMarks(heading: string): string {
  let end = heading.length;
  while (heading[end - 1] === "#") end--;
  return /[ \t]/.test(heading[end - 1] ?? "") ? heading.slice(0, end).trimEnd() : heading;
}

function pieces(text: string): string[] {
  const out: string[] = [];
  let part = "";
  const push = () => { if (part.trim()) out.push(part.replace(/^\s*\n/, "").trimEnd()); part = ""; };
  for (const paragraph of text.split(/\n{2,}/)) {
    if (part && part.length + 2 + paragraph.length > MAX_SECTION) push();
    part += (part ? "\n\n" : "") + paragraph;
    while (part.length > MAX_SECTION) {
      const rest = part.slice(cutAt(part, MAX_SECTION));
      part = part.slice(0, cutAt(part, MAX_SECTION));
      push();
      part = rest;
    }
  }
  push();
  return out;
}

// Where to cut so that no character written as two code units is split.
const cutAt = (s: string, at: number) => (/[\uD800-\uDBFF]/.test(s[at - 1] ?? "") ? at - 1 : at);

// Why a file can't be stored, or null. Exports give paths back, so they stay plain relative ones.
function refusal(path: string, content: string): string | null {
  if (path.length > 300 || /[\u0000-\u001f\u007f\\]/.test(path) || path.split("/").some((s) => s === "" || s === "." || s === "..")) {
    return "path: a relative path of up to 300 characters, such as runbooks/backups.md";
  }
  if (!/\.(md|markdown|txt)$/i.test(path)) return "only Markdown and text files (.md, .markdown, .txt)";
  if (content.includes("\u0000")) return "not a text file";
  if (!content.trim()) return "empty";
  const secrets = findSecrets(content);
  if (secrets.length) return `looks like it contains a secret (${secrets.map((f) => `line ${f.line}, ${f.rule}`).join("; ")}); store a reference instead`;
  return null;
}

/** The most sections of documents the brain holds, from DOCUMENT_SECTION_LIMIT: null when unset or unlimited, and 0 when it takes none. */
export function sectionLimitFromEnv(env: Record<string, string | undefined>): number | null {
  const set = env.DOCUMENT_SECTION_LIMIT;
  if (!set || set === "unlimited") return null;
  if (!/^\d{1,9}$/.test(set)) throw new Error("DOCUMENT_SECTION_LIMIT is a whole number: the most sections of documents the brain holds, 0 for no documents, or unlimited");
  return Number(set);
}

/**
 * The units of docs work a calendar month allows, from DOCUMENT_MONTHLY_ALLOWANCE: null when unset or unlimited, and then
 * nothing is counted. A unit is a section indexed or a second spent reading a linked site.
 */
export function documentAllowanceFromEnv(env: Record<string, string | undefined>): number | null {
  const set = env.DOCUMENT_MONTHLY_ALLOWANCE;
  if (!set || set === "unlimited") return null;
  if (!/^\d{1,9}$/.test(set)) throw new Error("DOCUMENT_MONTHLY_ALLOWANCE is a whole number: the sections indexed and seconds spent reading linked sites in a calendar month, or unlimited");
  return Number(set);
}

export class Documents {
  db: Queryable;
  model: string;
  limit: number | null;
  allowance: number | null;
  constructor(db: Queryable, model = DEFAULT_MODEL, limit: number | null = null, allowance: number | null = null) {
    this.db = db;
    this.model = model;
    this.limit = limit;
    this.allowance = allowance;
  }

  async settings(): Promise<DocumentSettings> {
    const { rows: [r] } = await this.db.query(
      `select documents_on() and $2::int is distinct from 0 as "on", viewer_owns_brain() and not token_limited() as "canChange", u.*, $2::int as "limit",
              case when $3::bigint is not null then json_build_object('used', document_work_used(), 'limit', $3::bigint, 'resets', to_char(document_month() + interval '1 month', 'YYYY-MM-DD')) end as allowance
       from document_usage($1) u`,
      [this.model, this.limit, this.allowance]);
    return r;
  }

  /** Throws when the month's allowance is used up, so that no reading of a site begins or goes on. */
  async needAllowance(): Promise<void> {
    if (this.allowance !== null && !(await this.db.query("select document_allowance_left($1) as is_left", [this.allowance])).rows[0].is_left) throw await this.usedUp();
  }

  /** Counts units of work done, when there is an allowance to count them against. */
  async countWork(units: number): Promise<void> {
    if (this.allowance !== null) await this.db.query("select count_document_work($1)", [units]);
  }

  private async usedUp(): Promise<AllowanceUsedUp> {
    const resets = new Date((await this.settings()).allowance!.resets).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
    return new AllowanceUsedUp(`this month's allowance of docs work is used up, and linking and refreshing work again on ${resets} (UTC)`);
  }

  async turn(on: unknown): Promise<DocumentSettings> {
    const turnedOn = parse(z.boolean(), on, "on");
    if (turnedOn && this.limit === 0) throw new Forbidden("documents aren't available in this brain");
    try {
      await this.db.query("select turn_documents($1)", [turnedOn]);
    } catch (e: any) {
      throw e.code === "42501" ? new Forbidden(e.message) : e;
    }
    return this.settings();
  }

  /** Adds each file, or replaces the one at its path. A file that can't be taken is refused, and the others go in. */
  async add(input: unknown): Promise<AddResult[]> {
    const { space, files } = parse(NewDocuments, input);
    const twice = files.find((f, i) => files.findIndex((g) => g.path === f.path) !== i);
    if (twice) throw new InvalidMemory(`files: ${twice.path} is there twice`);
    const owner = await this.ownerFor(space);
    let room = await this.room();
    const results: AddResult[] = [];
    for (const { path, content } of files) {
      const reason = refusal(path, content);
      if (reason) { results.push({ path, result: "refused", reason }); continue; }
      const { freed = 0, ...result } = await this.put(owner, path, content, room);
      if (result.result === "added" || result.result === "replaced") room += freed - result.sections!;
      results.push(result);
    }
    return results;
  }

  /** The space to add to, by its name or else the caller's own, when documents are on and the caller may add there. */
  async ownerFor(space?: string): Promise<string> {
    if (!(await this.on())) throw new Forbidden("documents are off: the brain owner turns them on");
    const { rows: [owner] } = await this.db.query(
      `select id from account where ((id = viewer() and ($1::text is null or name = $1)) or (name = $1 and is_member(id) and takes_memories(id)))
         and token_writes_documents(id)`, [space ?? null]);
    if (!owner) throw new InvalidMemory("space: your own, or a shared space you are in that isn't archived, by its name; a tool whose token is limited adds only where it may write");
    return owner.id;
  }

  /** Keeps a page of a linked site as a document of it, or replaces it. Answers why it can't when the brain is full, else null. */
  async putPage(site: string, path: string, url: string, content: string): Promise<string | null> {
    if (!(await this.on())) throw new Forbidden("documents were turned off");
    const { rows: [at] } = await this.db.query("select owner from document_site where id = $1", [site]);
    if (!at) return null;
    // Anyone can read the page, so an example key in it isn't a secret, and it isn't refused for one as a file is.
    const { full, reason } = await this.put(at.owner, path, content.replaceAll("\u0000", ""), await this.room(), { site, url });
    return full ? reason! : null;
  }

  // How many more sections fit under the limit. Adds with a limit go one at a time, so two at once can't both take the last.
  private async room(): Promise<number> {
    if (this.limit === null) return Infinity;
    await this.db.query("select pg_advisory_xact_lock(hashtext('openbrain.documents'))");
    return this.limit - (await this.settings()).sections;
  }

  // page: the page of a linked site it is. freed: how many sections the file it replaced had. full: refused for want of room.
  private async put(owner: string, path: string, content: string, room: number, page?: { site: string; url: string }): Promise<AddResult & { freed?: number; full?: boolean }> {
    const hash = createHash("sha256").update(content).digest("hex");
    const { rows: [old] } = await this.db.query(
      `select id, hash, site, changes_document(owner, author) as mine, (select count(*)::int from document_section s where s.document = d.id) as sections
       from document d where owner = $1 and path = $2`, [owner, path]);
    if (old && old.site !== (page?.site ?? null)) return { path, result: "refused", reason: old.site ? "a page of a linked site is at that path" : "a file is at that path" };
    if (old?.hash === hash) return { path, result: "unchanged" };
    if (old && !old.mine) return { path, result: "refused", reason: "someone else added it: only they, the space's manager or the brain owner replace it" };
    const { title, sections } = splitDocument(path, content);
    const freed = old?.sections ?? 0;
    if (sections.length > Math.max(room, 0) + freed) {
      return { path, result: "refused", full: true, reason: `over the limit: this brain holds up to ${this.limit} sections of documents and has ${this.limit! - room}; this file needs ${sections.length}` };
    }
    let id = old?.id;
    if (old) {
      await this.db.query("update document set title = $2, content = $3, hash = $4, updated_at = now() where id = $1", [id, title, content, hash]);
      await this.db.query("delete from document_section where document = $1", [id]);
    } else {
      try {
        ({ rows: [{ id }] } = await this.db.query(
          "insert into document (owner, path, title, content, hash, site, url) values ($1, $2, $3, $4, $5, $6, $7) returning id",
          [owner, path, title, content, hash, page?.site ?? null, page?.url ?? null]));
      } catch (e: any) {
        // Another request added the same path since the lookup.
        throw e.code === "23505" ? new Conflict(`${path} is being added by another request; try again`) : e;
      }
    }
    await this.db.query(
      `insert into document_section (document, owner, position, path, title, heading, body)
       select $1, $2, s.position, $3, $4, s.heading, s.body from jsonb_to_recordset($5::jsonb) as s (position int, heading text, body text)`,
      [id, owner, path, title, JSON.stringify(sections.map((s, position) => ({ position, ...s })))]);
    return { path, result: old ? "replaced" : "added", sections: sections.length, freed };
  }

  /**
   * A page of the files the caller sees, in the order they were added, after the id `after` when given. With q, only
   * those whose path or title holds it, or with a section that says all its words. A linked site's pages aren't files:
   * Sites.list has the sites.
   */
  async list(input: unknown = {}): Promise<{ documents: Document[]; next: string | null }> {
    const { space, after, limit, q } = parse(Page, input);
    const { rows } = await this.db.query(
      `select d.id, o.name as space, d.path, d.title, a.name as "addedBy", d.created_at as "createdAt", d.updated_at as "updatedAt",
              (select count(*)::int from document_section s where s.document = d.id) as sections, changes_document(d.owner, d.author) as "canChange"
       from document d join account o on o.id = d.owner join account a on a.id = d.author
       where d.site is null and ($1::text is null or o.name = $1) and ($2::uuid is null or d.id > $2)
         and ($4::text is null or strpos(lower(d.path), lower($4)) > 0 or strpos(lower(d.title), lower($4)) > 0
           or d.id in (select document from document_section where search @@ websearch_to_tsquery('english', $4)))
       order by d.id limit $3`,
      [space ?? null, after ?? null, limit, q || null]);
    return { documents: rows, next: rows.length === limit ? rows.at(-1).id : null };
  }

  /** Every file the caller sees, as it was added, and the addresses of the linked sites, whose pages aren't the caller's. */
  async export(): Promise<{ documents: { space: string; path: string; title: string; content: string; createdAt: Date; updatedAt: Date }[]; sites: { space: string; url: string }[] }> {
    const { rows } = await this.db.query(
      `select o.name as space, d.path, d.title, d.content, d.created_at as "createdAt", d.updated_at as "updatedAt"
       from document d join account o on o.id = d.owner where d.site is null order by d.id`);
    const { rows: sites } = await this.db.query("select o.name as space, s.url from document_site s join account o on o.id = s.owner order by s.id");
    return { documents: rows, sites };
  }

  async delete(id: string): Promise<void> {
    parse(z.uuid(), id, "id");
    if ((await this.db.query("delete from document where id = $1 returning id", [id])).rows.length) return;
    if ((await this.db.query("select 1 from document where id = $1", [id])).rows.length) {
      throw new Forbidden("a document is deleted only by whoever added it, its space's manager or the brain owner, and by a tool whose token is limited only where it may write");
    }
    throw new NotFound(`No document ${id}.`);
  }

  /** Deletes every document the caller may delete, linked sites too, in one space when it is named. How many. */
  async deleteAll(input: unknown = {}): Promise<number> {
    const { space } = parse(z.object({ space: Name.optional() }), input);
    const { rows } = await this.db.query(
      `delete from document where $1::text is null or owner = (select id from account where name = $1) returning id`, [space ?? null]);
    await this.db.query("delete from document_site where $1::text is null or owner = (select id from account where name = $1)", [space ?? null]);
    return rows.length;
  }

  /** One whole section, for reading past a search's passage. */
  async section(id: string): Promise<Section> {
    parse(z.uuid(), id, "id");
    const { rows: [r] } = await this.db.query(
      `select s.id, s.document, o.name as space, s.path, d.url, s.title, s.heading, s.body
       from document_section s join document d on d.id = s.document join account o on o.id = s.owner where s.id = $1`, [id]);
    if (!r || !(await this.on())) throw new NotFound(`No section ${id}.`);
    return withUrl(r);
  }

  /**
   * The best sections for a question, or none. Search always has a nearest section, so a section must be close enough in
   * meaning to count at all, and its words then help rank it. Where there is no vector to compare (vector is null, as
   * when embedQuery fails, or the section isn't embedded yet), it needs more than half the question's words instead.
   */
  async search(input: unknown, vector: string | null): Promise<FoundSection[]> {
    const { query, space } = parse(Search, input);
    if (!(await this.on())) return [];
    // As in memory search: no JIT, and the vector index keeps going until enough neighbours pass the filters.
    await this.db.query("select set_config('jit', 'off', true), set_config('hnsw.iterative_scan', 'relaxed_order', true), set_config('hnsw.ef_search', '100', true)");
    const params: unknown[] = [query, space ?? null, this.model];
    const dims = vector ? vector.split(",").length : 0;
    if (vector) params.push(vector, MIN_SECTION_SIMILARITY);
    const distance = `e.embedding::vector(${dims}) <=> $4::vector(${dims})`;
    const inSpace = "($2::text is null or s.owner = (select id from account where name = $2))";
    const { rows } = await this.db.query(
      `with asked as (select tsvector_to_array(to_tsvector('english', $1)) as words),
       q as (select words, (select string_agg('''' || replace(replace(w, '\\', '\\\\'), '''', '''''') || '''', ' | ') from unnest(words) w)::tsquery as any_word from asked),
       worded as (
         select c.id, row_number() over (order by c.rank desc, c.id) as r from (
           select s.id, s.search, ts_rank(s.search, (select any_word from q)) as rank from document_section s
           where s.search @@ (select any_word from q) and ${inSpace} order by rank desc, s.id limit 100) c
         left join section_embedding e on e.section = c.id and e.model = $3
         where case when ${vector ? "e.section is not null" : "false"} then ${vector ? `1 - (${distance}) >= $5` : "false"}
           else (select count(*) from q, unnest(q.words) w where w = any (tsvector_to_array(c.search))) * 2 > (select cardinality(words) from q) end),
       near as (${vector
         ? `select n.id, row_number() over (order by n.d, n.id) as r from (
              select e.section as id, ${distance} as d from section_embedding e
              where e.model = $3 and (select count(*) from document_section s where s.id = e.section and ${inSpace}) > 0
              order by ${distance} limit 100) n where 1 - n.d >= $5`
         : "select null::uuid as id, null::bigint as r where false"}),
       best as (select id, sum(1.0 / (60 + r)) as score from (select * from worded union all select * from near) x group by id order by score desc, id limit ${MAX_SECTIONS})
       select s.id, s.document, o.name as space, s.path, d.url, s.title, s.heading,
              coalesce(ts_headline('english', s.body, (select any_word from q), 'MaxWords=45, MinWords=25, StartSel="", StopSel=""'), s.body) as passage
       from best b join document_section s on s.id = b.id join document d on d.id = s.document join account o on o.id = s.owner order by b.score desc, b.id`,
      params);
    return rows.map((r) => ({ ...withUrl(r), passage: shorten(r.passage) }));
  }

  private async on(): Promise<boolean> {
    return this.limit !== 0 && (await this.db.query(`select documents_on() as "on"`)).rows[0].on;
  }
}

// Only a page of a linked site has an address: a file's section has no url key.
const withUrl = ({ url, ...section }: any) => (url ? { ...section, url } : section);

// On one line, cut between words when there is a space to cut at.
function shorten(passage: string): string {
  const flat = passage.replace(/\s+/g, " ").trim();
  if (flat.length <= MAX_PASSAGE) return flat;
  const cut = flat.slice(0, cutAt(flat, MAX_PASSAGE - 1));
  return `${cut.lastIndexOf(" ") > MAX_PASSAGE / 2 ? cut.slice(0, cut.lastIndexOf(" ")) : cut}…`;
}

/**
 * Embeds every section the viewer sees that has no vector for the embedder's model, one at a time: a section can take a
 * second on a small CPU, and a question waiting for the same embedder goes in between. A pass goes once through the sections in the order they were made, so a replaced file's new ones come
 * after it. Each takes a unit of the month's allowance, when there is one, and those past it wait for the next month. A
 * section that has a vector of another model took its unit then, so it takes none and doesn't wait. Returns how many.
 */
export async function embedSections(scope: Scope, embedder: Embedder, allowance: number | null = null): Promise<number> {
  let after: string | null = null;
  for (let total = 0; ; total++) {
    const { rows: [s] }: { rows: any[] } = await scope((db) => db.query(
      `select s.id, s.path || ' ' || s.title || ' ' || s.heading || E'\\n\\n' || s.body as text, o.indexed from document_section s
       cross join lateral (select exists (select 1 from section_embedding e where e.section = s.id) as indexed) o
       where documents_on() and (o.indexed or (select document_allowance_left($3))) and ($2::uuid is null or s.id > $2)
         and not exists (select 1 from section_embedding e where e.section = s.id and e.model = $1)
       order by s.id limit 1`, [embedder.model, after, allowance]));
    if (!s) return total;
    after = s.id;
    const [vector] = await embedder.embed([s.text], "document");
    // Nothing is stored when the section was replaced or deleted meanwhile.
    await scope(async (db) => {
      await db.query(
        `insert into section_embedding (section, model, embedding) select s.id, $2, $3::vector from document_section s where s.id = $1 on conflict do nothing`,
        [s.id, embedder.model, toVector(vector!)]);
      if (allowance !== null && !s.indexed) await db.query("select count_document_work(1)");
    });
  }
}
