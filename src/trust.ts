import { z } from "zod";

// What a memory says about itself besides its text: how it is known, how it turned out, what it rests on, and when and
// where it holds. Every field is optional, and a memory without them reads exactly as one stored before they existed.

export const BASES = ["stated", "observed", "inferred", "copied"] as const;
export const CONFIDENCES = ["low", "medium", "high"] as const;
export const STATUSES = ["planned", "tried", "failed", "done_unchecked", "verified"] as const;
export const EVIDENCE_TYPES = ["memory", "file", "url", "message", "command"] as const;

// How many days a memory of each kind stays fresh when it names no recheck date of its own. Kinds left out (a
// preference, a decision, an event, a person) don't go stale by age alone.
export const FRESH_DAYS: Record<string, number> = { project: 90, fact: 180, reference: 180 };

const day = z.iso.date("a date, YYYY-MM-DD");
const count = z.number().int().min(0).max(1_000_000);

const Outcome = z
  .strictObject({
    status: z.enum(STATUSES),
    attempts: count.optional(),
    successes: count.optional(),
    check: z.strictObject({ what: z.string().trim().min(1).max(500), passed: z.boolean() }).optional(),
    error: z.string().trim().min(1).max(4000).optional(),
  })
  .refine((o) => o.status !== "verified" || o.check?.passed === true, "verified needs a check that passed; until one has, use done_unchecked")
  .refine((o) => (o.successes ?? 0) <= (o.attempts ?? Infinity), "successes can't be more than attempts");

const Evidence = z.strictObject({
  type: z.enum(EVIDENCE_TYPES),
  ref: z.string().trim().min(1).max(1000),
  quote: z.string().trim().min(1).max(1000).optional(),
});

// null is the same as leaving a field out, except in a supersede, where it clears a limit the old version had.
export const trustFields = {
  recheckOn: z.union([day, z.literal("never")]).nullish(),
  basis: z.enum(BASES).nullish(),
  confidence: z.enum(CONFIDENCES).nullish(),
  outcome: Outcome.nullish(),
  evidence: z.array(Evidence).max(20).nullish(),
  scope: z.string().trim().min(1).max(500).nullish(),
  effectiveFrom: day.nullish(),
  effectiveTo: day.nullish(),
  reopenWhen: z.string().trim().min(1).max(500).nullish(),
};
const TrustInput = z.object(trustFields);
export type TrustInput = z.output<typeof TrustInput>;

// The rules that span fields: each returns what is wrong, for the writer to fix.
export function trustProblem(t: TrustInput): string | null {
  if (t.basis === "copied" && !t.evidence?.length) return "evidence: a copied memory needs at least one entry naming what it was copied from";
  if (t.effectiveFrom && t.effectiveTo && t.effectiveFrom > t.effectiveTo) return "effectiveTo: must not be before effectiveFrom";
  return null;
}

// A memory's own fields as they are read back: those it has, and no others.
export type Trust = {
  recheckOn?: string;
  basis?: (typeof BASES)[number];
  confidence?: (typeof CONFIDENCES)[number];
  outcome?: z.output<typeof Outcome>;
  evidence?: z.output<typeof Evidence>[];
  scope?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  reopenWhen?: string;
  // The above in a few words, for search results.
  qualifiers?: string;
};

// An exception's limits. A supersede that leaves them out keeps the old version's, so a correction never turns an
// exception into a standing rule.
export const LIMITS = ["scope", "effectiveFrom", "effectiveTo", "reopenWhen"] as const;

export const TRUST_COLUMNS = `m.recheck_on::text as recheck_on, m.basis, m.confidence, m.outcome, m.evidence, m.scope, m.effective_from::text as effective_from, m.effective_to::text as effective_to, m.reopen_when`;

// The day a memory is due a fresh look: its own date, else its kind's age; null when neither says one.
const byKind = Object.entries(FRESH_DAYS).map(([kind, days]) => `when '${kind}' then ${days}`).join(" ");
export const RECHECK_ON = `coalesce(m.recheck_on, (m.created_at at time zone 'UTC')::date + case m.kind ${byKind} end)`;
export const TODAY = `(now() at time zone 'UTC')::date`;

const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function recheckOn(r: any): string | undefined {
  if (r.recheck_on) return r.recheck_on === "infinity" ? "never" : r.recheck_on;
  const days = r.kind === undefined ? undefined : FRESH_DAYS[r.kind];
  return days === undefined ? undefined : isoDay(r.created_at.getTime() + days * DAY_MS);
}

export function toTrust(r: any): Trust {
  const all: Trust = {
    recheckOn: recheckOn(r), basis: r.basis, confidence: r.confidence, outcome: r.outcome, evidence: r.evidence,
    scope: r.scope, effectiveFrom: r.effective_from, effectiveTo: r.effective_to, reopenWhen: r.reopen_when,
  };
  all.qualifiers = qualifiers(all);
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v !== null && v !== undefined)) as Trust;
}

const short = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
};

function outcomeText({ status, attempts = 0 }: NonNullable<Trust["outcome"]>): string {
  const words = status === "done_unchecked" ? "done but unchecked" : status;
  return attempts > 1 ? `${words} after ${attempts} tries` : words;
}

// One short line of what a reader should weigh before relying on a memory, or undefined when it says nothing. Every
// search result pays for it in context, so a recheck date shows only once it has come.
export function qualifiers(t: Trust, today = isoDay(Date.now())): string | undefined {
  const known = [t.basis, t.confidence && `${t.confidence} confidence`].filter(Boolean).join(", ");
  const parts = [
    known,
    t.outcome && outcomeText(t.outcome),
    t.scope && `only for: ${short(t.scope)}`,
    t.effectiveFrom && t.effectiveFrom > today && `from ${t.effectiveFrom}`,
    t.effectiveTo && `${t.effectiveTo < today ? "ended" : "until"} ${t.effectiveTo}`,
    t.recheckOn && t.recheckOn !== "never" && t.recheckOn <= today && `recheck due since ${t.recheckOn}`,
    t.reopenWhen && `revisit when: ${short(t.reopenWhen)}`,
  ].filter(Boolean);
  return parts.length ? parts.join("; ") : undefined;
}
