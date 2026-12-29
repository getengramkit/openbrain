import { z } from "zod";
import { findSecrets, type Finding } from "./secrets.ts";
import { toVector, type Embedder } from "./embeddings.ts";
import { errorText } from "./log.ts";
import { LIMITS, RECHECK_ON, TODAY, TRUST_COLUMNS, toTrust, trustFields, trustProblem, type Trust } from "./trust.ts";

export type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type Memory = Trust & {
  id: string;
  createdAt: Date;
  title: string;
  content: string;
  kind: string;
  tags: string[];
  source: string;
  supersedes: string | null;
  supersededBy: string | null;
  metadata: Record<string, unknown>;
  // The account whose space holds it: a person's name, or a shared space's (the household's, or one a person made).
  space: string;
  // The person who wrote this version, set by the database from the signed-in account; null before authors were recorded.
  author: string | null;
  // The tool that wrote this version (its client token's client, or open-webui), set by the server from the
  // request and never from the memory sent, unlike metadata.client; null before writers were recorded.
  writer: string | null;
};

export class InvalidMemory extends Error {}
export class NotFound extends Error {}
// Row-level security refused a change the caller may not make, such as superseding someone else's memory in a shared space.
export class Forbidden extends Error {}
// The request conflicts with what is stored, such as a space name that is taken.
export class Conflict extends Error {}
/** The month's allowance of docs work is used up. */
export class AllowanceUsedUp extends Error {}
export class SecretDetected extends Error {
  findings: Finding[];
  constructor(findings: Finding[]) {
    super(
      `Rejected: this looks like it contains a secret (${findings.map((f) => `${f.rule}: ${f.preview}`).join(", ")}). ` +
        "Store a reference instead: the env var name, the secret manager path, or the file path.",
    );
    this.findings = findings;
  }
}
export class AlreadySuperseded extends Error {
  supersededBy: string | undefined;
  constructor(id: string, supersededBy?: string) {
    super(`Memory ${id} is already superseded${supersededBy ? ` by ${supersededBy}; supersede that one instead` : ""}.`);
    this.supersededBy = supersededBy;
  }
}

export const KINDS_HINT = "fact, preference, decision, event, person, project, reference, feedback, note";

export const NewMemory = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(20000),
  kind: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/, `lowercase slug, e.g. ${KINDS_HINT}`)
    .refine((k) => k !== "retraction", "use retract() to retract a memory"),
  tags: z.array(z.string().trim().toLowerCase().min(1).max(50)).max(20).default([]),
  source: z.string().trim().min(1).max(100),
  metadata: z.record(z.string(), z.unknown()).default({}),
  // Where to keep it: the writer's own space by default, or a shared space they are in (e.g. "household").
  space: z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional(),
  ...trustFields,
});
export type NewMemory = z.input<typeof NewMemory>;

export const SearchOptions = z.object({
  query: z.string().trim().max(500).optional(),
  kind: z.string().optional(),
  source: z.string().optional(),
  // One space the person sees, by its name: their own, or a shared space they are in.
  space: z.string().optional(),
  tags: z.array(z.string().toLowerCase()).optional(),
  since: z.coerce.date().optional(),
  until: z.coerce.date().optional(),
  includeSuperseded: z.boolean().default(false),
  // Only memories past their recheck date; without a query, the longest overdue first.
  due: z.boolean().default(false),
  // Leaves out memories whose effective dates have ended or not begun.
  inEffect: z.boolean().default(false),
  limit: z.number().int().min(1).max(200).default(20),
  offset: z.number().int().min(0).default(0),
});
export type SearchOptions = z.input<typeof SearchOptions>;

const COLUMNS = `m.id, m.created_at, m.title, m.content, m.kind, m.tags, m.source, m.supersedes, m.metadata, (select a.name from account a where a.id = m.owner) as space, (select a.name from account a where a.id = m.author) as author, m.writer, ${TRUST_COLUMNS}`;
const SELECT = `select ${COLUMNS}, s.id as superseded_by from memory m left join memory s on s.supersedes = m.id`;
const SUPERSEDED_BY = `(select s.id from memory s where s.supersedes = m.id)`;

const toMemory = (r: any): Memory => ({
  id: r.id,
  createdAt: r.created_at,
  title: r.title,
  content: r.content,
  kind: r.kind,
  tags: r.tags,
  source: r.source,
  supersedes: r.supersedes,
  supersededBy: r.superseded_by ?? null,
  metadata: r.metadata,
  space: r.space,
  author: r.author ?? null,
  writer: r.writer ?? null,
  ...toTrust(r),
});

function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new InvalidMemory(result.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));
  }
  return result.data;
}

function parseNew(input: unknown) {
  const memory = parse(NewMemory, input);
  const problem = trustProblem(memory);
  if (problem) throw new InvalidMemory(problem);
  return memory;
}

export type StoreOptions = {
  // Enables search by meaning; without it, search is keywords only.
  embedder?: Embedder;
  // Cosine similarity a memory needs to count as a meaning match.
  minSimilarity?: number;
  warn?: (message: string) => void;
  // The tool making the request (a client token's client, else its User-Agent). Stamped on what it
  // remembers or supersedes as metadata.client, unless the caller set metadata.client itself.
  client?: string;
  // The model behind the request, when the tool says (X-OpenBrain-Model). Stamped as metadata.model
  // the same way, unless the caller set metadata.model itself.
  model?: string;
};

type AnyWord = { words: string; excluded: string };

// Turns "a b -c" into {words: "a or b", excluded: "-c"}: the query where any word may match, while exclusions
// still apply. Null when the query has fewer than two words or already says "or".
function anyWord(query: string): AnyWord | null {
  const tokens = (query.match(/-?"[^"]*"|\S+/g) ?? []).filter((t) => t !== "-");
  if (tokens.some((t) => t.toLowerCase() === "or")) return null;
  const words = tokens.filter((t) => !t.startsWith("-"));
  return words.length > 1 ? { words: words.join(" or "), excluded: tokens.filter((t) => t.startsWith("-")).join(" ") } : null;
}

// The questions each embedder is embedding now. None is kept once it is answered.
const embedding = new WeakMap<Embedder, Map<string, Promise<number[][]>>>();

// The query's vector for search by meaning: null without an embedder, or when it fails or is too slow, so
// the search carries on with keywords. It needs no database, so callers run it before opening a transaction.
// A client that searches memories and documents for one question asks for its vector twice at once, and an embedder may
// take one question at a time, so searches asking the same question at the same moment wait for one embedding of it.
export async function embedQuery({ embedder, warn = console.warn }: Pick<StoreOptions, "embedder" | "warn">, query: string): Promise<string | null> {
  if (!embedder) return null;
  const asked = embedding.get(embedder) ?? new Map<string, Promise<number[][]>>();
  embedding.set(embedder, asked);
  try {
    let vectors = asked.get(query);
    if (!vectors) {
      vectors = embedder.embed([query], "query").finally(() => asked.delete(query));
      asked.set(query, vectors);
    }
    return toVector((await vectors)[0]!);
  } catch (e) {
    warn(`search by meaning unavailable, using keywords only: ${errorText(e)}`);
    return null;
  }
}

export class Memories {
  db: Queryable;
  embedder: Embedder | undefined;
  minSimilarity: number;
  warn: (message: string) => void;
  client: string | undefined;
  model: string | undefined;
  constructor(db: Queryable, options: StoreOptions = {}) {
    this.db = db;
    this.embedder = options.embedder;
    this.minSimilarity = options.minSimilarity ?? 0.55;
    this.warn = options.warn ?? console.warn;
    this.client = options.client;
    this.model = options.model;
  }

  async remember(input: NewMemory): Promise<Memory> {
    return this.insert(this.stamped(parseNew(input)), null);
  }

  // A supersede that leaves out tags keeps the old memory's tags; explicit tags, even [], replace them. An exception's
  // limits are kept the same way, and null clears one.
  async supersede(id: string, input: NewMemory): Promise<Memory> {
    parseNew(input);
    const old = await this.assertCurrent(id);
    const kept = Object.fromEntries(LIMITS.filter((k) => input[k] === undefined).map((k) => [k, old[k]]));
    const memory = this.stamped(parseNew({ ...input, ...kept }));
    if (input.tags === undefined) memory.tags = old.tags;
    return this.insert(memory, id);
  }

  async retract(id: string, reason: string, source: string): Promise<Memory> {
    const old = await this.assertCurrent(id);
    const r = parse(NewMemory.pick({ content: true, source: true }), { content: reason, source });
    return this.insert({ title: `Retracted: ${old.title}`.slice(0, 200), kind: "retraction", tags: old.tags, metadata: {}, ...r }, id);
  }

  async get(id: string): Promise<Memory> {
    const { rows } = await this.db.query(`${SELECT} where m.id = $1`, [parse(z.uuid(), id)]);
    if (!rows[0]) throw new NotFound(`No memory ${id}.`);
    return toMemory(rows[0]);
  }

  // Oldest first: the original memory, then each memory that superseded it.
  async history(id: string): Promise<Memory[]> {
    const { rows } = await this.db.query(
      `with recursive back as (
         select id, supersedes, 0 as depth from memory where id = $1
         union all
         select m.id, m.supersedes, b.depth + 1 from memory m join back b on m.id = b.supersedes
       ),
       chain as (
         select m.id, 0 as pos from memory m where m.id = (select id from back order by depth desc limit 1)
         union all
         select m.id, c.pos + 1 from memory m join chain c on m.supersedes = c.id
       )
       ${SELECT} join chain c on c.id = m.id order by c.pos`,
      [parse(z.uuid(), id)],
    );
    if (rows.length === 0) throw new NotFound(`No memory ${id}.`);
    return rows.map(toMemory);
  }

  // queryVector is the query's embedding when the caller already has it (see embedQuery), or null to search by
  // keywords only; left out, the query is embedded here.
  async search(input: SearchOptions = {}, queryVector?: string | null): Promise<Memory[]> {
    const o = parse(SearchOptions, input);
    const params: unknown[] = [];
    const where: string[] = [];
    const param = (v: unknown) => `$${params.push(v)}`;

    if (o.kind) where.push(`m.kind = ${param(o.kind)}`);
    if (o.source) where.push(`m.source = ${param(o.source)}`);
    if (o.space) where.push(`m.owner = (select a.id from account a where a.name = ${param(o.space)})`);
    if (o.tags?.length) where.push(`m.tags @> ${param(o.tags)}`);
    if (o.since) where.push(`m.created_at >= ${param(o.since)}`);
    if (o.until) where.push(`m.created_at < ${param(o.until)}`);
    if (o.due) where.push(`${RECHECK_ON} <= ${TODAY}`);
    if (o.inEffect) where.push(`coalesce(m.effective_from <= ${TODAY}, true) and coalesce(m.effective_to >= ${TODAY}, true)`);
    // Current means nothing supersedes it. Asked per row (the memory_supersedes_key index), so a newest-first list walks
    // the created_at index and stops at its page instead of joining every version.
    if (!o.includeSuperseded) where.push(`${SUPERSEDED_BY} is null and m.kind <> 'retraction'`);
    const matching = `from memory m ${where.length ? `where ${where.join(" and ")}` : ""}`;
    const page = (p = param) => `limit ${p(o.limit)} offset ${p(o.offset)}`;

    // Planner settings for this transaction: JIT costs more than it saves on these queries, and the vector index
    // keeps returning neighbours until enough of them pass the filters (pgvector's iterative scan).
    await this.db.query("select set_config('jit', 'off', true), set_config('hnsw.iterative_scan', 'relaxed_order', true)");
    if (!o.query) {
      const { rows } = await this.db.query(`select ${COLUMNS}, ${SUPERSEDED_BY} as superseded_by ${matching} order by ${o.due ? `${RECHECK_ON}, ` : ""}m.created_at desc ${page()}`, params);
      return rows.map(toMemory);
    }

    const query = o.query;
    const vector = queryVector === undefined ? await embedQuery(this, query) : queryVector;
    // Each list keeps its best `depth` matches. Past them a memory adds at most 1/(60 + depth) to its score, so the
    // page is the same as ranking every match, except that ties deep in a big brain may fall either way.
    const depth = o.offset + o.limit + 100;
    // any: leave out to require every word, or give a query where any word may match (see anyWord).
    const run = async (any?: AnyWord) => {
      const ps = [...params];
      const p = (v: unknown) => `$${ps.push(v)}`;
      const tsquery = `websearch_to_tsquery('english', ${p(any ? any.words : query)})`;
      const excluding = any?.excluded ? `and m.search @@ websearch_to_tsquery('english', ${p(any.excluded)})` : "";
      const like = p(`%${query.replace(/[\\%_]/g, "\\$&")}%`);
      const keywordMatch = `select m.id, m.created_at, row_number() over (order by ts_rank(m.search, ${tsquery}) desc, m.created_at desc) as r
        ${matching} ${where.length ? "and" : "where"} ((m.search @@ ${tsquery} ${excluding}) or m.title ilike ${like} or m.content ilike ${like})
        order by r limit ${p(depth)}`;

      // Keyword and meaning matches are merged by reciprocal rank fusion: each list adds 1/(60 + rank).
      // The meaning list walks the vector index nearest first and checks each candidate against the filters, one
      // lookup each (a subquery the planner keeps per row), until it has `depth` of them. The cast to the vector's
      // size matches the index for nomic-embed-text (see the search_indexes migration).
      const dims = vector ? vector.split(",").length : 0;
      const distance = `e.embedding::vector(${dims}) <=> ${vector ? p(vector) : ""}::vector(${dims})`;
      const meaningMatch = vector
        ? `union all
           select near.id, m.created_at, row_number() over (order by near.d) as r from (
             select e.memory_id as id, ${distance} as d
             from memory_embedding e
             where e.model = ${p(this.embedder!.model)}
               and (select count(*) ${matching} ${where.length ? "and" : "where"} m.id = e.memory_id) > 0
             order by ${distance} limit ${p(depth)}
           ) near join memory m on m.id = near.id where 1 - near.d >= ${p(this.minSimilarity)}`
        : "";

      const { rows } = await this.db.query(
        `with fused as (
           select id, created_at, sum(1.0 / (60 + r)) as score
           from (select * from (${keywordMatch}) keyword ${meaningMatch}) ranked
           group by id, created_at
           order by score desc, created_at desc ${page(p)}
         )
         select ${COLUMNS}, s.id as superseded_by from fused f join memory m on m.id = f.id left join memory s on s.supersedes = m.id
         order by f.score desc, f.created_at desc`,
        ps,
      );
      return rows.map(toMemory);
    };

    const found = await run();
    // A multi-word query that fills less than a page as a whole may still match more memories on some of its words.
    // Those follow the whole-query matches, so a long question that half-matches one memory doesn't hide another.
    const any = o.offset === 0 && found.length < o.limit ? anyWord(query) : null;
    if (!any) return found;
    const seen = new Set(found.map((m) => m.id));
    return [...found, ...(await run(any)).filter((m) => !seen.has(m.id))].slice(0, o.limit);
  }

  // Counts of current memories by kind, tag and source, most common first.
  async facets(): Promise<Record<"kinds" | "tags" | "sources", Array<{ value: string; count: number }>>> {
    const count = async (from: string, column: string) =>
      (await this.db.query(`select ${column} as value, count(*)::int as count from ${from} group by 1 order by 2 desc, 1`)).rows;
    return {
      kinds: await count("current_memory", "kind"),
      tags: await count("current_memory, unnest(tags) as tag", "tag"),
      sources: await count("current_memory", "source"),
    };
  }

  private stamped(m: z.output<typeof NewMemory>): z.output<typeof NewMemory> {
    const metadata = { ...m.metadata };
    if (this.client && metadata.client === undefined) metadata.client = this.client;
    if (this.model && metadata.model === undefined) metadata.model = this.model;
    return { ...m, metadata };
  }

  private async assertCurrent(id: string): Promise<Memory> {
    const m = await this.get(id);
    if (m.supersededBy) throw new AlreadySuperseded(id, m.supersededBy);
    return m;
  }

  private async insert(m: z.output<typeof NewMemory> | (Omit<z.output<typeof NewMemory>, "kind"> & { kind: string }), supersedes: string | null) {
    const findings = findSecrets([m.title, m.content, ...m.tags, JSON.stringify(m.metadata), JSON.stringify([m.outcome, m.evidence]), m.scope, m.reopenWhen].join("\n"));
    if (findings.length) throw new SecretDetected(findings);
    try {
      const { rows } = await this.db.query(
        `insert into memory as m (title, content, kind, tags, source, metadata, supersedes, owner, writer,
           recheck_on, basis, confidence, outcome, evidence, scope, effective_from, effective_to, reopen_when)
         values ($1, $2, $3, $4, $5, $6, $7, case when $8::text is null then viewer() else (select id from account where name = $8) end, $9,
           $10, $11, $12, $13, $14, $15, $16, $17, $18)
         returning ${COLUMNS}`,
        [m.title, m.content, m.kind, m.tags, m.source, m.metadata, supersedes, ("space" in m && m.space) || null, this.client ?? null,
          m.recheckOn === "never" ? "infinity" : m.recheckOn, m.basis, m.confidence, m.outcome, m.evidence && JSON.stringify(m.evidence),
          m.scope, m.effectiveFrom, m.effectiveTo, m.reopenWhen],
      );
      return toMemory(rows[0]);
    } catch (e: any) {
      // Another writer superseded the same memory between our check and insert.
      if (e.code === "23505" && e.constraint === "memory_supersedes_key") throw new AlreadySuperseded(supersedes!);
      // Row-level security refused a retraction: the caller didn't write the memory's first version and doesn't manage its
      // space, or the space is archived, or the caller only reads it (an agent).
      if (e.code === "42501" && m.kind === "retraction") {
        throw new Forbidden(
          "A memory is retracted only by the author of its first version, its space's manager or the brain owner (superseding it doesn't count), and an archived space takes no changes.",
        );
      }
      // Row-level security refused the space, or no account has that name.
      if (e.code === "42501" || (e.code === "23502" && e.column === "owner")) {
        throw new InvalidMemory("space: you can write to your own space or a shared space you are in (list_spaces), by its name; an archived space takes no new memories, and a tool whose token is limited saves only where its limits allow");
      }
      throw e;
    }
  }
}
