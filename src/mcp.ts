import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { KINDS_HINT, type Memories, type Memory } from "./memory.ts";
import { publicMessage } from "./errors.ts";
import { logError } from "./log.ts";
import { snippet } from "./markdown.ts";
import { OPENWEBUI_CLIENT } from "./openwebui.ts";
import { Spaces } from "./spaces.ts";
import { BASES, CONFIDENCES, EVIDENCE_TYPES, STATUSES } from "./trust.ts";

const TRUST_INSTRUCTIONS = `- Mark your own conclusions basis inferred. Give a one-off or temporary exception a scope and effectiveTo, so it doesn't become the rule.
- A search result may carry a note in [brackets], such as inferred, ended or recheck due: weigh it first, and when one is due, check it and call supersede_memory.`;

const INSTRUCTIONS = `OpenBrain is the signed-in person's long-term memory, shared by every AI tool they use.
- You see their own memories and the shared spaces they are in: the household (shared with the people they live with) and any space a person made, for a project or a group. Each memory's space says which; list_spaces names them.
- Remember into their own space by default. Use a shared space only for what its members should know: "household" for the house and everyone in it, or the space made for that project or group.
- Search before you save, so you do not store duplicates.
- Memories cannot be edited. When one is outdated or wrong, call supersede_memory with the corrected one, or retract_memory.
- Never store secrets: no passwords, tokens, API keys or private keys. Store a reference instead: the env var name, the secret manager path, or the file path.
- One idea per memory. Write it so it makes sense on its own months from now: what is true, and why it matters.
${TRUST_INSTRUCTIONS}
- Set source to the tool you are running in (claude-code, opencode, ...). Put your model name in metadata.model.`;

// Added where there are machines to run tasks (TASK_HOSTS).
const TASK_INSTRUCTIONS = `
- To hand work to the house's agents (Claude or the local models), call file_task. Never file a task with save_memory.`;

// For an end user of a developer's app: its own memories only, so nothing about households or the house's agents.
const END_USER_INSTRUCTIONS = `OpenBrain is this user's long-term memory, private to them.
- You see only their own memories.
- Search before you save, so you do not store duplicates.
- Memories cannot be edited. When one is outdated or wrong, call supersede_memory with the corrected one, or retract_memory.
- Never store secrets: no passwords, tokens, API keys or private keys.
- One idea per memory. Write it so it makes sense on its own months from now: what is true, and why it matters.
${TRUST_INSTRUCTIONS}`;

// What a memory says about itself besides its text (src/trust.ts).
const trust = {
  basis: z.enum(BASES).optional(),
  confidence: z.enum(CONFIDENCES).optional(),
  recheckOn: z.string().optional(),
  outcome: z
    .object({
      status: z.enum(STATUSES),
      attempts: z.number().optional(),
      successes: z.number().optional(),
      check: z.object({ what: z.string(), passed: z.boolean() }).optional(),
      error: z.string().optional(),
    })
    .optional(),
  evidence: z.array(z.object({ type: z.enum(EVIDENCE_TYPES), ref: z.string(), quote: z.string().optional() })).optional(),
  scope: z.string().optional(),
  effectiveFrom: z.string().optional(),
  effectiveTo: z.string().optional(),
  reopenWhen: z.string().optional(),
};
const describedTrust = {
  ...trust,
  basis: trust.basis.describe("How it is known. copied needs evidence."),
  recheckOn: trust.recheckOn.describe('YYYY-MM-DD to look again, or "never". Default: by kind.'),
  outcome: trust.outcome.describe("How work turned out. verified needs a check that passed; error is the raw text."),
  evidence: trust.evidence.describe("What it was drawn from."),
  scope: trust.scope.describe("For an exception: the only case it applies to."),
  effectiveTo: trust.effectiveTo.describe("Its last day, YYYY-MM-DD."),
  reopenWhen: trust.reopenWhen.describe("What would reopen the decision."),
};

const memoryFields = {
  title: z.string().describe("Short headline, under 200 characters."),
  content: z.string().describe("The memory itself, in Markdown. Self-contained: say what is true and why it matters."),
  kind: z.string().describe(`Lowercase slug. Usually one of: ${KINDS_HINT}.`),
  tags: z.array(z.string()).optional().describe("Lowercase topic tags, e.g. laptop, k8s, backups."),
  source: z.string().describe("The tool writing this memory, e.g. claude-code."),
  metadata: z.record(z.string(), z.unknown()).optional().describe("Extra structured data, e.g. {model, project, url}."),
  space: z
    .string()
    .optional()
    .describe('Where to keep it: omit for the person\'s own space, or the name of a shared space they are in (list_spaces), e.g. "household". A superseding memory always stays where the original lives.'),
  ...describedTrust,
};
// supersede_memory takes the same fields, explained once, in save_memory: every session pays for each word of a tool's schema.
// It keeps an exception's limits unless told otherwise; null clears one.
const supersedeFields = {
  ...memoryFields,
  ...trust,
  scope: trust.scope.nullable(),
  effectiveFrom: trust.effectiveFrom.nullable(),
  effectiveTo: trust.effectiveTo.nullable(),
  reopenWhen: trust.reopenWhen.nullable(),
};

const memoryId = z.string().describe("The memory's id, as search_memories gives it.");
const latestId = z.string().describe("The memory's id. It must be the latest version.");

// The text part is for clients that ignore structuredContent, so a search lists each result on one line.
const result = (data: object, text = JSON.stringify(data)) => ({
  content: [{ type: "text" as const, text }],
  structuredContent: data as Record<string, unknown>,
});

const SEARCH_LIMIT = 8;

// What a search returns for each memory: enough to pick one, not the whole text (get_memory has that).
const compact = (m: Memory) => ({ id: m.id, title: m.title, kind: m.kind, space: m.space, updated: m.createdAt.toISOString(), ...(m.qualifiers ? { qualifiers: m.qualifiers } : {}), snippet: snippet(m.content) });

const searchSummary = (memories: Array<ReturnType<typeof compact>>) =>
  memories.length
    ? `${memories.length} memories; use get_memory with an id for the full text.\n${memories.map((m) => `${m.id} · ${m.kind} · ${m.qualifiers ? `[${m.qualifiers}] ` : ""}${m.title} — ${m.snippet}`).join("\n")}`
    : "No memories found.";

// Called after every successful tool call, for usage metrics.
export type ToolLog = (name: string, args: Record<string, unknown>, result: unknown) => Promise<void>;

// Runs one tool call's database work as the signed-in person, in a transaction of its own that ends with the call.
export type ToolScope = <T>(run: (store: Memories, log: ToolLog) => Promise<T>) => Promise<T>;

type Tools = {
  scope: ToolScope;
  // A search query's vector, computed before the call's transaction opens; null searches by keywords only.
  embedQuery: (query: string) => Promise<string | null>;
  // The tool calling (the token's client, or the User-Agent's product), recorded as a filed task's source.
  client?: string;
  // The Open WebUI chat the call came from (its X-OpenWebUI-Chat-Id header), so a task's result can be posted back.
  chatId?: string;
  // True when an app's key acts for one of its end users, who has no household and files no tasks.
  endUser?: boolean;
  // The machines that run tasks (TASK_HOSTS); with none, file_task isn't offered.
  taskHosts?: string[];
};

// The task board: household tasks, worked by a task listener on the filer's own credentials.
const SEVERITIES = ["low", "normal", "high", "critical"] as const;
/**
 * The machines with a task runner of their own, from TASK_HOSTS: a task tagged host:<name> runs on that machine.
 * Lowercase, as tags are.
 */
export const taskHostsFromEnv = (env: Record<string, string | undefined>): string[] =>
  (env.TASK_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function createMcpServer({ scope, embedQuery, client, chatId, endUser = false, taskHosts = [] }: Tools): McpServer {
  const filesTasks = !endUser && taskHosts.length > 0;
  // Known failures (bad input, secrets, conflicts) go back to the model as tool errors it can act on.
  const call = async <D extends object>(name: string, args: Record<string, unknown>, work: (store: Memories) => Promise<D>, summarize?: (data: D) => string) => {
    try {
      const data = await scope(async (store, log) => {
        const data = await work(store);
        await log(name, args, data);
        return data;
      });
      return result(data, summarize?.(data));
    } catch (e) {
      const message = publicMessage(e);
      if (!message) {
        logError("tool failed", e);
        throw e;
      }
      return { isError: true, content: [{ type: "text" as const, text: message }] };
    }
  };
  const tool =
    <A extends Record<string, unknown>>(name: string, work: (store: Memories, args: A) => Promise<object>) =>
    (args: A) =>
      call(name, args, (store) => work(store, args));

  const server = new McpServer({ name: "openbrain", version: "0.1.2" }, { instructions: endUser ? END_USER_INSTRUCTIONS : INSTRUCTIONS + (filesTasks ? TASK_INSTRUCTIONS : "") });

  server.registerTool(
    "save_memory",
    { description: "Store a new memory. Search first with search_memories; if a similar memory exists, use supersede_memory instead.", inputSchema: memoryFields },
    async (args) => {
      // Chat models in Open WebUI keep saving tasks with save_memory, where no agent picks them up.
      if (filesTasks && client?.startsWith(OPENWEBUI_CLIENT) && (args.kind === "task" || args.tags?.includes("task"))) {
        return { isError: true, content: [{ type: "text" as const, text: "Tasks aren't saved with save_memory. Call file_task with a title, the brief and a severity to hand this to the house's agents." }] };
      }
      return call("save_memory", args, (store) => store.remember(args));
    },
  );

  if (filesTasks) server.registerTool(
    "file_task",
    {
      description:
        "Hand work to the house's agents. Files an open task in the household space, which everyone in the house can read, " +
        "so tell the user before filing anything private. A run starts within seconds on the user's own connected credentials, " +
        "and the result comes back to them (and to this chat).",
      inputSchema: {
        title: z.string().describe("The task in one line, under 200 characters."),
        brief: z.string().describe("The full request in the user's words: the goal, the details, and what done looks like."),
        severity: z
          .enum(SEVERITIES)
          .describe('Who works it: "critical" (Claude Opus), "high" (Claude Sonnet), "normal" or "low" (the local models). Use "normal" unless the user says it is urgent or big.'),
        local: z.boolean().optional().describe("True when the user says local only or no Claude: the local models work it whatever its severity."),
        host: z
          .enum(taskHosts)
          .optional()
          .describe("Only when the work must happen on one machine (its files, GPU, apps or services): that machine runs it. Leave out otherwise."),
      },
    },
    async ({ title, brief, severity, local, host }) =>
      call(
        "file_task",
        { title, severity, local, host },
        (store) =>
          store.remember({
            title,
            content: brief,
            kind: "task",
            tags: ["task", "open", severity, ...(local ? ["local"] : []), ...(host ? [`host:${host}`] : [])],
            source: client || "mcp",
            metadata: chatId && UUID.test(chatId) ? { chat_id: chatId } : {},
            space: "household",
          }),
        (task) =>
          `Filed task ${task.id} in household (${severity}${local ? ", local" : ""}${host ? `, on ${host}` : ""}): ${task.title}. Its tags show open, in-progress, done or blocked.`,
      ),
  );

  server.registerTool(
    "search_memories",
    {
      description:
        "Search memories by keywords and filters. Returns current memories only unless includeSuperseded is true. " +
        "Each result is the title and a short snippet: use get_memory for full text.",
      inputSchema: {
        query: z.string().optional().describe("Keywords or a phrase. Supports quotes, OR and -exclusions."),
        kind: z.string().optional(),
        source: z.string().optional(),
        tags: z.array(z.string()).optional().describe("Match memories that have all of these tags."),
        since: z.string().optional().describe("ISO date: only memories created on or after it."),
        until: z.string().optional().describe("ISO date: only memories created before it."),
        space: z.string().optional().describe("Only memories in this space: the person's own space, or a shared space they are in, by name."),
        includeSuperseded: z.boolean().optional(),
        due: z.boolean().optional().describe("Only memories past their recheck date; without a query, longest overdue first."),
        inEffect: z.boolean().optional().describe("Leave out memories that have ended or not begun."),
        limit: z.number().int().optional().describe(`Default ${SEARCH_LIMIT}, max 200.`),
        offset: z.number().int().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const query = args.query?.trim();
      const vector = query ? await embedQuery(query) : null;
      return call(
        "search_memories",
        args,
        async (store) => ({ memories: (await store.search({ ...args, limit: args.limit ?? SEARCH_LIMIT }, vector)).map(compact) }),
        (data) => searchSummary(data.memories),
      );
    },
  );

  if (!endUser) server.registerTool(
    "list_spaces",
    {
      description:
        "List this person's spaces: their own, then the shared spaces they are in or manage (the household, and spaces made for a " +
        "project or a group), each with its name, label, members, the person's role in it and whether it is archived (read-only). " +
        "Use it to find the space to save a memory to, or to search in.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    tool("list_spaces", async (store) => ({ spaces: await new Spaces(store.db).list() })),
  );

  server.registerTool(
    "get_memory",
    {
      description: "Get one memory's full text and details by id, including what superseded it, if anything. Use it when a search result's snippet isn't enough; for every version of it, use get_memory_history.",
      inputSchema: { id: memoryId },
      annotations: { readOnlyHint: true },
    },
    tool("get_memory", (store, { id }) => store.get(id)),
  );

  server.registerTool(
    "get_memory_history",
    {
      description: "Get every version of a memory in full, oldest first, given the id of any of them. Use it to see what changed and why; for one version, use get_memory.",
      inputSchema: { id: memoryId },
      annotations: { readOnlyHint: true },
    },
    tool("get_memory_history", async (store, { id }) => ({ memories: await store.history(id) })),
  );

  server.registerTool(
    "supersede_memory",
    {
      description: "Replace a memory with a corrected or updated one; if it is wrong and nothing replaces it, use retract_memory. The old memory stays in history but drops out of search results. Leave out tags to keep the old memory's tags, and scope, dates or reopenWhen to keep its limits (null clears one).",
      inputSchema: { id: latestId, ...supersedeFields },
    },
    tool("supersede_memory", (store, { id, ...memory }) => store.supersede(id, memory)),
  );

  server.registerTool(
    "retract_memory",
    {
      description: "Withdraw a memory that is wrong and has no replacement; if it has one, use supersede_memory. It stays in history but drops out of search results.",
      inputSchema: { id: latestId, reason: z.string().describe("Why it is being retracted."), source: z.string().describe("The tool retracting it, e.g. claude-code.") },
    },
    tool("retract_memory", (store, { id, reason, source }) => store.retract(id, reason, source)),
  );

  return server;
}
