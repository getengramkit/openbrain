import { findSecrets } from "./secrets.ts";
import { Forbidden, type Queryable } from "./memory.ts";

export type NewEvent = {
  kind: string;
  name: string;
  source: string;
  key?: string;
  occurredAt?: Date;
  detail?: Record<string, unknown>;
};

type Count = { name: string; count: number };

// How long events are kept (keepDays), and how long a search's text is kept in them (queryDays). null keeps them for
// good, as an OpenBrain does unless EVENT_RETENTION_DAYS or QUERY_RETENTION_DAYS is set.
export type Retention = { keepDays?: number | null; queryDays?: number | null };

export function retentionFromEnv(env: Record<string, string | undefined>): { keepDays: number | null; queryDays: number | null } {
  const days = (name: string) => {
    const value = env[name];
    if (!value) return null;
    if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`${name} is a whole number of days, at least 1, or unset to keep everything`);
    return Number(value);
  };
  return { keepDays: days("EVENT_RETENTION_DAYS"), queryDays: days("QUERY_RETENTION_DAYS") };
}

// String values in detail are scanned like memories are; anything secret-looking is replaced.
const redact = (detail: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(detail).map(([k, v]) => [k, typeof v === "string" && findSecrets(v).length ? "[redacted]" : v]),
  );

export class Events {
  db: Queryable;
  constructor(db: Queryable) {
    this.db = db;
  }

  // Returns false when an event with the same key was already recorded.
  async record(e: NewEvent): Promise<boolean> {
    const { rows } = await this.db.query(
      `insert into event (kind, name, source, key, occurred_at, detail)
       values ($1, $2, $3, $4, coalesce($5, now()), $6)
       on conflict (key) do nothing returning id`,
      [e.kind, e.name.slice(0, 200), e.source.slice(0, 100), e.key ?? null, e.occurredAt ?? null, redact(e.detail ?? {})],
    );
    return rows.length > 0;
  }

  // Deletes events older than keepDays and drops the search text of those older than queryDays (expire_events); a limit
  // left out or null keeps everything it would have taken.
  async expire({ keepDays = null, queryDays = null }: Retention = {}): Promise<{ deleted: number; stripped: number }> {
    const { rows } = await this.db.query("select deleted, stripped from expire_events($1, $2)", [keepDays, queryDays]);
    return rows[0];
  }

  async metrics(days = 30) {
    const q = async (sql: string, params: unknown[] = []) => (await this.db.query(sql, params)).rows;
    const since = `now() - make_interval(days => $1)`;
    // They count, and quote the searches of, every tool the person uses, not only the spaces a limited token reaches.
    if ((await q("select token_limited() as limited"))[0].limited) throw new Forbidden("a token limited to some spaces doesn't read usage");

    const [totals] = await q(
      `select
         (select count(*) from current_memory)::int as current,
         (select count(*) from memory)::int as versions,
         (select count(*) from memory where supersedes is not null and kind <> 'retraction')::int as superseded,
         (select count(*) from memory where kind = 'retraction')::int as retracted,
         (select count(*) from memory where created_at > now() - interval '7 days')::int as "lastWeek",
         (select count(distinct memory_id) from memory_embedding e join current_memory c on c.id = e.memory_id)::int as embedded,
         (select count(*) from event where kind = 'tool_call' and occurred_at > ${since})::int as "toolCalls"`,
      [days],
    );

    const counted = (kind: string): Promise<Count[]> =>
      q(
        `select name, count(*)::int as count from event where kind = $2 and occurred_at > ${since}
         group by name order by count desc, name limit 15`,
        [days, kind],
      );

    const recalls = `select (jsonb_array_elements_text(detail->'ids'))::uuid as id from event
      where kind = 'tool_call' and detail ? 'ids' and occurred_at > ${since}`;

    return {
      days,
      totals,
      weekly: (await q(
        `select to_char(w, 'Mon DD') as week, count(m.id)::int as count
         from generate_series(date_trunc('week', now()) - interval '11 weeks', date_trunc('week', now()), interval '1 week') w
         left join memory m on date_trunc('week', m.created_at) = w
         group by w order by w`,
      )) as Array<{ week: string; count: number }>,
      topSkills: await counted("skill"),
      sessions: await counted("session"),
      toolCalls: await counted("tool_call"),
      bySource: (await q(`select source as name, count(*)::int as count from current_memory group by 1 order by 2 desc, 1`)) as Count[],
      byKind: (await q(`select kind as name, count(*)::int as count from current_memory group by 1 order by 2 desc, 1`)) as Count[],
      mostRecalled: (await q(
        `select m.id, m.title, count(*)::int as count from (${recalls}) r join memory m on m.id = r.id
         group by m.id, m.title order by count desc, m.title limit 10`,
        [days],
      )) as Array<{ id: string; title: string; count: number }>,
      topQueries: (await q(
        `select detail->>'query' as query, count(*)::int as count from event
         where kind = 'tool_call' and detail ? 'query' and occurred_at > ${since}
         group by 1 order by 2 desc, 1 limit 10`,
        [days],
      )) as Array<{ query: string; count: number }>,
      // Current memories nothing has ever retrieved, oldest first: candidates for review.
      neverRecalled: (await q(
        `select c.id, c.title, c.created_at as "createdAt" from current_memory c
         where not exists (
           select 1 from event e where e.kind = 'tool_call' and e.detail->'ids' ? c.id::text
         )
         order by c.created_at limit 10`,
      )) as Array<{ id: string; title: string; createdAt: Date }>,
    };
  }
}

export type Metrics = Awaited<ReturnType<Events["metrics"]>>;
