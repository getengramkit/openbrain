import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { embedQuery, InvalidMemory, Memories, NotFound, type Memory, type StoreOptions } from "./memory.ts";
import type { MemoryEvent, MemoryFeed } from "./stream.ts";
import { Events } from "./events.ts";
import { createMcpServer, type ToolLog, type ToolScope } from "./mcp.ts";
import { statusOf } from "./errors.ts";
import { errorPage, homePage, loginPage, memoryPage, metricsPage, setupPage } from "./dashboard.ts";
import { createSession, LoginLimiter, readCookie, SESSION_COOKIE, sessionAccount, verifyPassword } from "./auth.ts";
import { hashToken, type Account, type Accounts, type Open } from "./accounts.ts";
import { parseJot } from "./capture.ts";
import { InvalidWebuiUser, OPENWEBUI_CLIENT, OPENWEBUI_JWT_HEADER, webuiUser } from "./openwebui.ts";
import { END_USER_HEADER, END_USER_ID, EndUsers } from "./end-users.ts";
import { Spaces } from "./spaces.ts";
import { DashboardConnections, InvalidProof, isProof, publicKeyOf, verifyProof } from "./proofs.ts";
import { Documents } from "./documents.ts";
import type { Scope } from "./embeddings.ts";
import { Sites, type Reading } from "./sites.ts";
import { errorText, logError, requestIdOf, routeOf } from "./log.ts";

type Auth = { sessionSecret: string };
type Options = {
  accounts: Accounts;
  // Database access scoped to the signed-in account; every request's reads and writes go through it.
  open: Open;
  storeOptions?: StoreOptions;
  auth?: Auth;
  // Where people reach the dashboard (e.g. through tailscale serve); form posts from it are accepted. Its origin is also
  // the audience a dashboard's proof must name (src/proofs.ts); unset, no proof is taken.
  publicUrl?: string;
  // Announces new memories to /api/stream; without it the stream is unavailable.
  feed?: MemoryFeed;
  streamPingMs?: number;
  // Called once sections may need embedding: documents were added, or turned on.
  onDocuments?: () => void;
  // Called once a person has asked for a site to be read, with their own access to the database.
  onSite?: (scope: Scope, site: Reading) => void;
  // The most sections of documents the brain holds: null for no limit, 0 for no documents.
  documentSectionLimit?: number | null;
  // The units of docs work a calendar month allows: null for no allowance.
  documentAllowance?: number | null;
  // Open WebUI's user-info JWT secret. When set, requests with an open-webui client token act as the person
  // the JWT names (src/openwebui.ts); unset, they act as the token's owner.
  openWebuiJwtSecret?: string;
  // The dashboard on another site whose pages may call the REST API from a browser, and may connect a key whose proofs
  // then sign in (src/proofs.ts); without it, neither is.
  dashboard?: { origin: string };
  // The machines that run tasks, for file_task (src/mcp.ts); with none, it isn't offered.
  taskHosts?: string[];
};
// token: a bearer token of a person, an agent, or an app acting for one of its end users (X-End-User).
// key: any bearer token, an app's acting for no one too. app: an app's, acting for no one, to manage its end users.
type Access = "public" | "token" | "key" | "app" | "session";
// Handlers run inside the request's transaction and return the answer, which is sent once that has committed: a request
// that follows it already sees the change, and a write that didn't commit is never answered as stored.
type Answer = (res: ServerResponse) => void;
type Handler = (req: IncomingMessage, url: URL, match: RegExpMatchArray) => Promise<Answer>;
// What a signed-in request works with: stores that can only reach that account's memories.
type Signed = { store: Memories; events: Events; account: SignedIn };
// Who a request is signed in as; client is set when a client token signed it, and endUser when an app's key acts for
// one of its end users (the account is then the end user's). tokenHash is the token's, null for a dashboard session.
type Caller = Account & { client?: string | null; endUser?: { app: string; id: string } };
// connection is the dashboard connection whose proof signed the request in, and proofEnds when that proof ends, in
// seconds; a token has neither. holds says whether the token or connection still signs in as it did, for a request that
// stays open.
type SignedIn = Caller & { tokenHash: string | null; connection?: string; proofEnds?: number; holds?: () => Promise<boolean> };
// The tool and model a token-signed request writes as, for metadata.client and metadata.model.
type Writer = { client: string; model?: string };

const MAX_BODY = 1024 * 1024;
const READY_TIMEOUT_MS = 2000;
const STREAM_PING_MS = 25_000;
const MAX_MAP = 500, DEFAULT_MAP = 200, MAP_PAGE = 200;

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new InvalidMemory("body: larger than 1 MB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const text = await readBody(req);
  try {
    return JSON.parse(text || "null");
  } catch {
    throw new InvalidMemory("body: not valid JSON");
  }
}

const readForm = async (req: IncomingMessage) => new URLSearchParams(await readBody(req));

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
}

function sendHtml(res: ServerResponse, status: number, html: string) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" }).end(html);
}

function redirect(res: ServerResponse, location: string, headers: Record<string, string> = {}) {
  res.writeHead(303, { location, ...headers }).end();
}

const json = (status: number, data: unknown): Answer => (res) => sendJson(res, status, data);
const html = (status: number, page: string): Answer => (res) => sendHtml(res, status, page);
const seeOther = (location: string, headers?: Record<string, string>): Answer => (res) => redirect(res, location, headers);

const bearer = (req: IncomingMessage) => (req.headers.authorization ?? "").match(/^Bearer (.+)$/)?.[1] ?? "";

// Forms must come from a page on this host or the public URL (the session cookie is also SameSite=Strict).
function sameOrigin(req: IncomingMessage, publicUrl?: string): boolean {
  try {
    const origin = new URL(req.headers.origin ?? "").host;
    const allowed = [req.headers.host, req.headers["x-forwarded-host"], publicUrl && new URL(publicUrl).host];
    return allowed.includes(origin);
  } catch {
    return false;
  }
}

// The calling tool, from its User-Agent, e.g. "claude-code/2.1.3 (cli)" → "claude-code".
const clientOf = (req: IncomingMessage) => (req.headers["user-agent"] ?? "unknown").split(/[\s/]/)[0]!.slice(0, 100) || "unknown";

// The model the calling tool says it is running, e.g. Open WebUI's "X-OpenBrain-Model: {{MODEL_ID}}".
const modelOf = (req: IncomingMessage) => {
  const value = req.headers["x-openbrain-model"];
  return (typeof value === "string" && value.trim().slice(0, 200)) || undefined;
};

// Only searches with a query, and direct gets, count as recalling a memory.
function recallDetail(name: string, args: Record<string, unknown>, result: unknown): Record<string, unknown> {
  const detail: Record<string, unknown> = {};
  if (typeof args.query === "string" && args.query) detail.query = args.query;
  const list = (result as { memories?: Memory[] })?.memories;
  if (list && detail.query) detail.ids = list.map((m) => m.id);
  if (name === "get_memory" && (result as Memory)?.id) detail.ids = [(result as Memory).id];
  return detail;
}

function searchParams(url: URL) {
  const p = url.searchParams;
  const num = (k: string) => (p.has(k) ? Number(p.get(k)) : undefined);
  return {
    query: p.get("q") ?? undefined,
    kind: p.get("kind") || undefined,
    source: p.get("source") || undefined,
    space: p.get("space") || undefined,
    tags: p.getAll("tag").filter(Boolean),
    since: p.get("since") || undefined,
    until: p.get("until") || undefined,
    includeSuperseded: p.get("all") === "true",
    due: p.get("due") === "true",
    inEffect: p.get("in_effect") === "true",
    limit: num("limit"),
    offset: num("offset"),
  };
}

const EventBatch = z
  .array(
    z.object({
      kind: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
      name: z.string().min(1).max(200),
      source: z.string().min(1).max(100),
      key: z.string().max(300).optional(),
      occurredAt: z.coerce.date().optional(),
      detail: z.record(z.string(), z.unknown()).optional(),
    }),
  )
  .max(1000);

const needsJson = (url: URL) => url.pathname === "/mcp" || url.pathname.startsWith("/api/") || url.pathname === "/healthz" || url.pathname === "/readyz";

export const toolLogger = (events: Events, source: string): ToolLog => (name, args, result) =>
  events.record({ kind: "tool_call", name, source, detail: recallDetail(name, args, result) }).then(
    () => {},
    (e) => logError("tool call not recorded", e),
  );

export function createHandler({ accounts, open, storeOptions, auth, publicUrl, feed, streamPingMs = STREAM_PING_MS, onDocuments, onSite, documentSectionLimit, documentAllowance, openWebuiJwtSecret, taskHosts, dashboard }: Options) {
  const connections = new DashboardConnections(accounts.db);
  const audience = publicUrl ? new URL(publicUrl).origin : undefined;
  const limiter = new LoginLimiter();
  // A request's database access: its account's, within its token's limits.
  const openAs = <T>(account: SignedIn, fn: Parameters<typeof open<T>>[1]) => open(account.id, fn, account.tokenHash);
  // writer: the tool (and model) behind a token-signed request, stamped on what it writes; dashboard
  // requests have none.
  const signed = (db: Parameters<Parameters<Open>[1]>[0], account: SignedIn, writer?: Writer): Signed =>
    ({ store: new Memories(db, { ...storeOptions, ...writer }), events: new Events(db), account });
  const writerOf = (req: IncomingMessage, account: SignedIn): Writer => ({ client: account.client ?? clientOf(req), model: modelOf(req) });

  const id = "([^/]+)";
  // The routes over one signed-in request's stores; public routes use neither store.
  const routesFor = ({ store, events, account }: Signed): Array<[string, RegExp, Access, Handler]> => {
  const logTool = (req: IncomingMessage) => toolLogger(events, clientOf(req));

  // REST calls are logged under the same names as the MCP tools they mirror.
  const tool = async <T>(req: IncomingMessage, name: string, args: Record<string, unknown>, run: () => Promise<T>) => {
    const result = await run();
    const log = logTool(req);
    if (name !== "search_memories" || args.query) await log(name, args, name === "search_memories" ? { memories: result } : result);
    return result;
  };

  return [
    ["GET", /^\/healthz$/, "public", async () => json(200, { ok: true })],
    // Unlike /healthz, which only says the process is up, this fails when the database cannot answer.
    ["GET", /^\/readyz$/, "public", async () => {
      const timeout = AbortSignal.timeout(READY_TIMEOUT_MS);
      const gone = new Promise<never>((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason)));
      try {
        await Promise.race([accounts.db.query("select 1"), gone]);
        return json(200, { ok: true });
      } catch (e) {
        console.warn(`not ready: ${errorText(e)}`);
        return json(503, { ok: false });
      }
    }],

    // For apps that hold a person's token (a console or task listener) and need to know whose it is. An app's key also
    // names the app, and the end user it acts for; a client token names the client it was made for. onlyReads is there when
    // the token can't write anywhere, so a dashboard can refuse one that can.
    ["GET", /^\/api\/whoami$/, "key", async () => {
      const client = account.client ? { client: account.client } : {};
      if (account.endUser) return json(200, { account: account.name, app: account.endUser.app, endUser: account.endUser.id, ...client });
      if (account.kind === "app") return json(200, { account: account.name, app: account.name, ...client });
      return json(200, { account: account.name, ...client, ...(account.tokenHash && (await connections.onlyReads(account.tokenHash)) && { onlyReads: true }) });
    }],
    ["GET", /^\/api\/memories$/, "token", async (req, url) => {
      const args = searchParams(url);
      // log=false keeps the query out of the event log: a per-prompt lookup sends every prompt as a query.
      const search = () => store.search(args);
      return json(200, url.searchParams.get("log") === "false" ? await search() : await tool(req, "search_memories", args, search));
    }],
    // What a map draws: the newest current memories the caller sees, without their content. links is empty, as this brain
    // learns none; a server in front of it that does answers the same shape with them.
    ["GET", /^\/api\/map$/, "token", async (_req, url) => {
      const limit = Number(url.searchParams.get("limit") ?? DEFAULT_MAP);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MAP) throw new InvalidMemory(`limit: a whole number from 1 to ${MAX_MAP}`);
      const found: Memory[] = [];
      while (found.length <= limit) {
        const page = await store.search({ limit: MAP_PAGE, offset: found.length });
        found.push(...page);
        if (page.length < MAP_PAGE) break;
      }
      const memories = found.slice(0, limit).map((m) => ({ id: m.id, title: m.title, kind: m.kind, space: m.space, author: m.author, createdAt: m.createdAt, tags: m.tags }));
      return json(200, { memories, links: [], more: found.length > limit });
    }],
    ["POST", /^\/api\/memories$/, "token", async (req) => {
      const body = (await readJson(req)) as any;
      return json(201, await tool(req, "save_memory", {}, () => store.remember(body)));
    }],
    ["POST", /^\/api\/jot$/, "token", async (req) => {
      const body = ((await readJson(req)) ?? {}) as { text?: string; source?: string };
      if (!body.text?.trim()) throw new InvalidMemory("text: write something to jot");
      const jot = parseJot(body.text);
      return json(201, await tool(req, "save_memory", {}, () => store.remember({ ...jot, source: body.source || "api" })));
    }],
    ["GET", new RegExp(`^/api/memories/${id}$`), "token", async (req, _url, m) =>
      json(200, await tool(req, "get_memory", {}, () => store.get(m[1]!)))],
    ["GET", new RegExp(`^/api/memories/${id}/history$`), "token", async (req, _url, m) =>
      json(200, await tool(req, "get_memory_history", {}, () => store.history(m[1]!)))],
    ["POST", new RegExp(`^/api/memories/${id}/supersede$`), "token", async (req, _url, m) => {
      const body = (await readJson(req)) as any;
      return json(201, await tool(req, "supersede_memory", {}, () => store.supersede(m[1]!, body)));
    }],
    ["POST", new RegExp(`^/api/memories/${id}/retract$`), "token", async (req, _url, m) => {
      const body = ((await readJson(req)) ?? {}) as { reason?: string; source?: string };
      return json(201, await tool(req, "retract_memory", {}, () => store.retract(m[1]!, body.reason ?? "", body.source ?? "")));
    }],
    ["GET", /^\/api\/facets$/, "token", async () => json(200, await store.facets())],
    ["GET", /^\/api\/metrics$/, "token", async () => json(200, await events.metrics())],
    ["POST", /^\/api\/events$/, "token", async (req) => {
      const parsed = EventBatch.safeParse(await readJson(req));
      if (!parsed.success) throw new InvalidMemory(`events: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
      let recorded = 0;
      for (const e of parsed.data) if (await events.record(e)) recorded++;
      return json(201, { recorded });
    }],

    ["GET", /^\/login$/, "public", async (_req, url) => html(200, loginPage(safeNext(url.searchParams.get("next")))) ],
    ["POST", /^\/login$/, "public", async (req) => {
      const form = await readForm(req);
      const next = safeNext(form.get("next"));
      if (!auth) return html(503, setupPage());
      if (!sameOrigin(req, publicUrl)) return html(403, errorPage(403, "Cross-site form submissions are not allowed.", false));
      if (!limiter.allowed()) return html(429, loginPage(next, "Too many failed attempts. Try again in 15 minutes."));
      const person = await accounts.forLogin({ name: form.get("name") ?? "" });
      if (!person || !verifyPassword(form.get("password") ?? "", person.passwordHash)) {
        limiter.fail();
        return html(401, loginPage(next, "Wrong name or password."));
      }
      const { token: session, maxAge } = createSession(auth.sessionSecret, person);
      return seeOther(next, { "set-cookie": `${SESSION_COOKIE}=${session}; HttpOnly; SameSite=Strict; Secure; Path=/; Max-Age=${maxAge}` });
    }],
    ["POST", /^\/logout$/, "session", async () =>
      seeOther("/login", { "set-cookie": `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Secure; Path=/; Max-Age=0` })],

    ["GET", /^\/$/, "session", async (_req, url) => html(200, await homePage(store, url))],
    ["GET", /^\/metrics$/, "session", async () => html(200, metricsPage(await events.metrics()))],
    ["GET", new RegExp(`^/m/${id}$`), "session", async (_req, _url, m) => html(200, await memoryPage(store, m[1]!))],
    ["POST", /^\/memories$/, "session", async (req) => {
      const jot = parseJot((await readForm(req)).get("content") ?? "");
      const m = await store.remember({ ...jot, source: "dashboard" });
      return seeOther(`/m/${m.id}`);
    }],
    ["POST", new RegExp(`^/m/${id}/supersede$`), "session", async (req, _url, match) => {
      const form = await readForm(req);
      const tags = (form.get("tags") ?? "").split(",").map((t) => t.trim()).filter(Boolean);
      const m = await store.supersede(match[1]!, {
        title: form.get("title") ?? "",
        content: form.get("content") ?? "",
        kind: form.get("kind") ?? "",
        tags,
        source: "dashboard",
      });
      return seeOther(`/m/${m.id}`);
    }],
    ["POST", new RegExp(`^/m/${id}/retract$`), "session", async (req, _url, match) => {
      const r = await store.retract(match[1]!, (await readForm(req)).get("reason") ?? "", "dashboard");
      return seeOther(`/m/${r.id}`);
    }],
  ];
  };
  // For matching only: a route's method, path and access never depend on who is asking.
  const table = routesFor({} as Signed);

  // Stateless: a fresh MCP server per request, so any number of clients can connect. The request itself holds no
  // database connection: each tool call opens its own transaction, so a client that is slow or has gone cannot pin one.
  async function mcp(req: IncomingMessage, res: ServerResponse, account: SignedIn) {
    const writer = writerOf(req, account);
    const scope: ToolScope = (run) =>
      openAs(account, (db) => {
        const { store, events } = signed(db, account, writer);
        return run(store, toolLogger(events, clientOf(req)));
      });
    const chatHeader = req.headers["x-openwebui-chat-id"];
    const server = createMcpServer({
      scope,
      embedQuery: (query) => embedQuery({ embedder: storeOptions?.embedder, warn: storeOptions?.warn }, query),
      client: writer.client,
      chatId: typeof chatHeader === "string" ? chatHeader : undefined,
      endUser: Boolean(account.endUser),
      taskHosts,
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.method === "POST" ? await readJson(req) : undefined);
  }

  // Server-sent events for each new memory the caller can see, optionally only one kind and tags (?kind=, ?tags=a,b).
  // Like /mcp it holds no database connection while open: each event is checked in a short transaction as the caller,
  // so row-level security decides what they see, and a slow or gone client pins nothing.
  function stream(res: ServerResponse, url: URL, account: SignedIn, feed: MemoryFeed) {
    const kind = url.searchParams.get("kind") || undefined;
    const tags = url.searchParams.getAll("tags").flatMap((v) => v.split(",")).map((t) => t.trim().toLowerCase()).filter(Boolean);
    const wanted = (e: MemoryEvent) => (!kind || e.kind === kind) && tags.every((t) => e.tags.includes(t));
    const visible = (e: MemoryEvent) =>
      openAs(account, (db) => new Memories(db).get(e.id)).then(() => true, (err) => (err instanceof NotFound ? false : Promise.reject(err)));

    // A revoked token or an ended connection ends its streams, at the next memory or ping.
    const stillIn = async () => {
      if (!account.holds || (await account.holds())) return true;
      res.end();
      return false;
    };

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" });
    res.write(": connected\n\n");
    // One at a time, so events reach the client in the order they were announced.
    let queue = Promise.resolve();
    const unsubscribe = feed.subscribe((e) => {
      if (!wanted(e)) return;
      queue = queue.then(async () => {
        if (res.closed || !(await stillIn())) return;
        if (await visible(e)) res.write(`event: memory\ndata: ${JSON.stringify(e)}\n\n`);
      }).catch((err) => logError("stream check failed", err));
    }, () => res.end());
    const ping = setInterval(() => {
      stillIn().then((ok) => { if (ok && !res.closed) res.write(": ping\n\n"); }, (err) => logError("stream check failed", err));
    }, streamPingMs);
    // A stream lasts no longer than the proof that opened it: its reader opens another with a new proof.
    const over = account.proofEnds && setTimeout(() => res.end(), Math.max(0, account.proofEnds * 1000 - Date.now()));
    res.on("close", () => {
      clearInterval(ping);
      if (over) clearTimeout(over);
      unsubscribe();
    });
  }

  // Open WebUI signs in with one token for all its users, so the token's owner says nothing about who is asking:
  // the request acts as the person its user JWT names, or is refused. It never falls back to the token's owner.
  async function webuiPerson(req: IncomingMessage, res: ServerResponse, secret: string): Promise<Caller | null> {
    let email: string;
    try {
      const header = req.headers[OPENWEBUI_JWT_HEADER];
      email = webuiUser(typeof header === "string" ? header : undefined, secret).email;
    } catch (e) {
      if (!(e instanceof InvalidWebuiUser)) throw e;
      sendJson(res, 401, { error: e.message });
      return null;
    }
    const person = await accounts.byWebuiEmail(email);
    if (!person) {
      sendJson(res, 401, { error: `no OpenBrain account has Open WebUI email ${email} (npm run account -- webui-email <name> <email>)` });
      return null;
    }
    return { ...person, client: OPENWEBUI_CLIENT };
  }

  // An app's key acts for the end user X-End-User names: one the app created and has not disabled. Any other token
  // naming one is refused, so a caller never believes it is acting for an end user when it is not.
  async function actingFor(req: IncomingMessage, res: ServerResponse, account: Caller): Promise<Caller | null> {
    const id = req.headers[END_USER_HEADER];
    if (id === undefined) return account;
    if (account.kind !== "app") {
      sendJson(res, 403, { error: "only an app's key acts for an end user (X-End-User)" });
      return null;
    }
    if (typeof id !== "string" || !END_USER_ID.test(id)) {
      sendJson(res, 400, { error: "X-End-User: 1 to 128 printable ASCII characters, no spaces" });
      return null;
    }
    const user = await accounts.endUser(account.id, id);
    if (!user || user.disabled) {
      sendJson(res, 403, { error: user ? `end user ${id} is disabled` : `${account.name} has no end user ${id}; create it with POST /api/end-users` });
      return null;
    }
    return { id: user.id, name: user.name, kind: user.kind, client: account.client, endUser: { app: account.name, id } };
  }

  // Who a bearer token signs in as for this access, or null once the request has been answered with why not.
  async function signInByToken(req: IncomingMessage, res: ServerResponse, url: URL, access: "token" | "key" | "app"): Promise<SignedIn | null> {
    if (dashboard && access !== "app" && isProof(bearer(req))) return signInByProof(req, res, url);
    const byToken = await accounts.byToken(bearer(req));
    if (!byToken) {
      sendJson(res, 401, { error: "missing or wrong bearer token" });
      return null;
    }
    const account = await actingFor(req, res, byToken);
    if (!account) return null;
    if (access === "app" && account.kind !== "app") {
      sendJson(res, 403, { error: "only an app's key, acting for no end user, manages end users" });
      return null;
    }
    if (access === "token" && account.kind === "app") {
      sendJson(res, 400, { error: "an app's key reaches memories only as one of its end users: name it in X-End-User" });
      return null;
    }
    // Open WebUI's token is a person's (or an agent's); an app's key never acts as the person a JWT names.
    const caller = byToken.kind !== "app" && account.client === OPENWEBUI_CLIENT && openWebuiJwtSecret ? await webuiPerson(req, res, openWebuiJwtSecret) : account;
    return caller && { ...caller, tokenHash: hashToken(bearer(req)), holds: async () => (await accounts.byToken(bearer(req))) !== null };
  }

  // A proof acts as the token its connection was made with, within that token's limits, and only asks: all it may change
  // is to end its own connection. Which route it asks is read from the path as routing reads it, dots resolved.
  async function signInByProof(req: IncomingMessage, res: ServerResponse, url: URL): Promise<SignedIn | null> {
    let proof;
    try {
      if (!audience) throw new InvalidProof("this brain takes no dashboard's proof until PUBLIC_URL, the address it is reached at, is set");
      proof = await verifyProof(bearer(req), (id) => connections.live(id), audience);
    } catch (e) {
      if (!(e instanceof InvalidProof)) throw e;
      sendJson(res, 401, { error: e.message });
      return null;
    }
    if (req.method !== "GET" && !(req.method === "DELETE" && /^\/api\/dashboard-connections\/[^/]+$/.test(url.pathname))) {
      sendJson(res, 403, { error: "a dashboard's proof only reads" });
      return null;
    }
    // What the person's tools searched for isn't among the memories they chose to show.
    if (url.pathname === "/api/metrics") {
      sendJson(res, 403, { error: "a dashboard's proof doesn't read usage" });
      return null;
    }
    const { id, connection, expires } = proof;
    return { ...connection.account, tokenHash: connection.tokenHash, connection: id, proofEnds: expires, holds: async () => (await connections.live(id)) !== null };
  }

  // Makes a connection between the token that signs the request and the public key the body carries, or ends one: a
  // token ends any of its connections, a proof only its own.
  async function connection(req: IncomingMessage, res: ServerResponse, url: URL, id: string | undefined) {
    const account = await signIn(req, res, url, "token");
    if (!account) return;
    if (id !== undefined) {
      if (account.connection !== undefined && account.connection !== id) return sendJson(res, 403, { error: "a dashboard's proof ends only its own connection" });
      if (!account.tokenHash || !(await connections.end(id, account.tokenHash))) return sendJson(res, 404, { error: "no such connection" });
      return void res.writeHead(204).end();
    }
    // Open WebUI's token stands for whoever its JWT names, which a connection doesn't carry.
    if (account.client === OPENWEBUI_CLIENT) return sendJson(res, 403, { error: "connect a dashboard with a token of its own, not Open WebUI's" });
    const publicKey = publicKeyOf(((await readJson(req)) as { publicKey?: unknown } | null)?.publicKey);
    if (!publicKey) return sendJson(res, 400, { error: "publicKey: an Ed25519 public key, its 32 bytes in unpadded base64url (a JWK's x)" });
    const made = await connections.make(account.tokenHash!, publicKey);
    if (!made) return sendJson(res, 403, { error: "connect a dashboard with a tool's own token, limited to spaces it only reads (npm run account -- limit)" });
    sendJson(res, 201, { id: made });
  }

  // Lets the dashboard's pages call the REST API from the browser. Cookies are never taken (no allow-credentials), so a
  // page gets only what its own Authorization header grants. Answers a preflight, and is then true.
  function crossOrigin(req: IncomingMessage, res: ServerResponse, path: string): boolean {
    if (!dashboard || !path.startsWith("/api/")) return false;
    res.setHeader("vary", "Origin");
    if (req.headers.origin !== dashboard.origin) return false;
    res.setHeader("access-control-allow-origin", dashboard.origin);
    if (req.method !== "OPTIONS") return false;
    res.writeHead(204, { "access-control-allow-methods": "GET, POST, DELETE", "access-control-allow-headers": "authorization, content-type", "access-control-max-age": "600" }).end();
    return true;
  }

  // The person a request is signed in as, or null once the request has been answered with why not.
  async function signIn(req: IncomingMessage, res: ServerResponse, url: URL, access: Exclude<Access, "public">): Promise<SignedIn | null> {
    if (access !== "session") return signInByToken(req, res, url, access);
    if (!auth) {
      sendHtml(res, 503, setupPage());
      return null;
    }
    const account = await sessionAccount(readCookie(req.headers.cookie, SESSION_COOKIE), auth.sessionSecret, (id) => accounts.forLogin({ id }));
    if (!account) {
      if (req.method === "GET") redirect(res, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
      else sendHtml(res, 401, errorPage(401, "Your session has expired. Log in again.", false));
      return null;
    }
    if (req.method !== "GET" && !sameOrigin(req, publicUrl)) {
      sendHtml(res, 403, errorPage(403, "Cross-site form submissions are not allowed."));
      return null;
    }
    return { ...account, tokenHash: null };
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    // A request line such as GET //[ is not a URL; parsing it would throw outside the try and end the process.
    if (!URL.canParse(req.url ?? "/", "http://localhost")) return sendJson(res, 400, { error: "bad request path" });
    const url = new URL(req.url ?? "/", "http://localhost");
    if (crossOrigin(req, res, url.pathname)) return;
    const started = Date.now();
    try {
      const connecting = dashboard && url.pathname.match(/^\/api\/dashboard-connections(?:\/([^/]+))?$/);
      if (connecting && req.method === (connecting[1] === undefined ? "POST" : "DELETE")) return await connection(req, res, url, connecting[1]);
      if (url.pathname === "/mcp") {
        // Stateless, so there is no stream to open for a GET and no session to end with a DELETE.
        if (req.method !== "POST") return void res.writeHead(405, { allow: "POST", "content-type": "application/json" }).end(JSON.stringify({ error: "method not allowed" }));
        const account = await signIn(req, res, url, "token");
        if (account) await mcp(req, res, account);
        return;
      }
      if (url.pathname === "/api/stream" && req.method === "GET") {
        if (!feed) return sendJson(res, 503, { error: "stream unavailable" });
        const account = await signIn(req, res, url, "token");
        if (account) stream(res, url, account, feed);
        return;
      }
      const managing = endUserCall(req.method, url.pathname);
      if (managing) {
        const account = await signIn(req, res, url, "app");
        if (!account) return;
        const body = req.method === "POST" && !managing.id ? await readJson(req) : undefined;
        // Answered only once committed, so a request that follows the answer already acts for the end user, or is
        // already refused for one just disabled.
        const [status, answer] = await openAs(account, (db) => managing.run(new EndUsers(db), url, body));
        return sendJson(res, status, answer);
      }
      const spaceCall = spaceRoute(req.method, url.pathname);
      if (spaceCall) {
        const account = await signIn(req, res, url, "token");
        if (!account) return;
        const body = spaceCall.body ? await readJson(req) : undefined;
        // Answered only once committed, so a request that follows the answer already sees the change.
        const [status, answer] = await openAs(account, (db) => spaceCall.run(new Spaces(db), body));
        return status === 204 ? void res.writeHead(204).end() : sendJson(res, status, answer);
      }
      const documentCall = documentRoute(req.method, url);
      if (documentCall) {
        const account = await signIn(req, res, url, "token");
        if (!account) return;
        const body = documentCall.body ? await readJson(req) : undefined;
        // Embedded before the transaction opens, as an MCP search's query is.
        const vector = documentCall.question ? await embedQuery({ embedder: storeOptions?.embedder, warn: storeOptions?.warn }, documentCall.question) : null;
        const [status, answer] = await openAs(account, (db) => documentCall.run(new Documents(db, storeOptions?.embedder?.model, documentSectionLimit, documentAllowance), body, vector));
        if (documentCall.reads) {
          onSite?.((fn) => openAs(account, fn), answer as Reading);
          return sendJson(res, status, { id: (answer as Reading).id });
        }
        if (documentCall.body) onDocuments?.();
        return status === 204 ? void res.writeHead(204).end() : sendJson(res, status, answer);
      }
      const i = table.findIndex(([method, pattern]) => req.method === method && pattern.test(url.pathname));
      if (i >= 0) {
        const [, pattern, access, handle] = table[i]!;
        const match = url.pathname.match(pattern)!;
        if (access === "public") return (await handle(req, url, match))(res);
        const account = await signIn(req, res, url, access);
        if (account) {
          const writer = access === "session" ? undefined : writerOf(req, account);
          const answer = await openAs(account, (db) => routesFor(signed(db, account, writer))[i]![3](req, url, match));
          answer(res);
        }
        return;
      }
      if (needsJson(url)) sendJson(res, 404, { error: "not found" });
      else sendHtml(res, 404, errorPage(404, "No such page."));
    } catch (e) {
      const status = statusOf(e) ?? 500;
      const message = status === 500 ? "internal error" : (e as Error).message;
      if (status === 500) logError("request failed", e, { requestId: requestIdOf(req), route: routeOf(req.method, url.pathname), status, ms: Date.now() - started });
      if (res.headersSent) return;
      if (needsJson(url)) sendJson(res, status, { error: message });
      else sendHtml(res, status, errorPage(status, message));
    }
  };
}

// The end-user management call a request is, if any: an app's key creating, listing, looking up, disabling, enabling,
// exporting or erasing its end users.
// The shared-space calls: the caller's own space and the shared spaces they are in, and the ones they make and manage.
// body says whether the call reads a JSON body. 204 answers no body.
type SpaceCall = { body: boolean; run: (spaces: Spaces, body: unknown) => Promise<[number, unknown]> };

function spaceRoute(method: string | undefined, path: string): SpaceCall | null {
  if (path === "/api/spaces" && method === "GET") return { body: false, run: async (spaces) => [200, { spaces: await spaces.list() }] };
  if (path === "/api/spaces" && method === "POST") return { body: true, run: async (spaces, body) => [201, await spaces.create(body)] };
  const one = path.match(/^\/api\/spaces\/([^/]+)(?:\/(rename|members|manager|archive|unarchive)(?:\/([^/]+))?)?$/);
  if (!one) return null;
  const name = decodeSegment(one[1]!), action = one[2], member = one[3] === undefined ? undefined : decodeSegment(one[3]);
  const field = (body: unknown, key: string) => (body as Record<string, unknown> | null | undefined)?.[key];
  if (member !== undefined) {
    if (method !== "DELETE" || action !== "members") return null;
    // The space as the caller now sees it, or 204 when they removed themselves and no longer see it.
    return { body: false, run: async (spaces) => {
      await spaces.removeMember(name, member);
      const still = (await spaces.list()).find((s) => s.name === name);
      return still ? [200, still] : [204, null];
    } };
  }
  if (method === "GET" && !action) return { body: false, run: async (spaces) => [200, await spaces.get(name)] };
  if (method === "DELETE" && !action) return { body: false, run: async (spaces) => (await spaces.delete(name), [204, null]) };
  if (method === "POST" && action === "rename") return { body: true, run: async (spaces, body) => [200, await spaces.relabel(name, field(body, "label"))] };
  if (method === "POST" && action === "manager") return { body: true, run: async (spaces, body) => [200, await spaces.setManager(name, field(body, "name"))] };
  if (method === "POST" && action === "members") return { body: true, run: async (spaces, body) => [200, await spaces.addMember(name, field(body, "name"))] };
  if (method === "POST" && (action === "archive" || action === "unarchive")) return { body: false, run: async (spaces) => [200, await spaces.archive(name, action === "archive")] };
  return null;
}

// The document calls: the switch, and the files the caller adds, lists, searches, exports and deletes. question is a
// search's, to embed; body says whether the call reads a JSON body, which only the calls that add or turn on do; reads
// says that its answer is a linked site to read now.
type DocumentCall = { body?: boolean; reads?: boolean; question?: string; run: (documents: Documents, body: unknown, vector: string | null) => Promise<[number, unknown]> };

function documentRoute(method: string | undefined, url: URL): DocumentCall | null {
  const site = url.pathname.match(/^\/api\/documents\/sites(?:\/([^/]+)(\/refresh)?)?$/);
  if (site) {
    const sites = (documents: Documents) => new Sites(documents.db, documents), id = site[1] === undefined ? undefined : decodeSegment(site[1]);
    if (id === undefined && method === "GET") return { run: async (documents) => [200, { sites: await sites(documents).list() }] };
    if (id === undefined && method === "POST") return { body: true, reads: true, run: async (documents, body) => [202, await sites(documents).add(body)] };
    if (id !== undefined && site[2] && method === "POST") return { reads: true, run: async (documents) => [202, await sites(documents).refresh(id)] };
    if (id !== undefined && !site[2] && method === "DELETE") return { run: async (documents) => (await sites(documents).delete(id), [204, null]) };
    return null;
  }
  const match = url.pathname.match(/^\/api\/documents(?:\/(settings|search|export|sections\/([^/]+)|[^/]+))?$/);
  if (!match) return null;
  const what = match[1], section = match[2];
  const param = (name: string) => url.searchParams.get(name) || undefined;
  const space = param("space"), limit = param("limit"), query = param("q");
  if (what === undefined) {
    if (method === "GET") return { run: async (documents) => [200, await documents.list({ space, after: param("after"), limit: limit && Number(limit), q: query })] };
    if (method === "POST") return { body: true, run: async (documents, body) => [200, { files: await documents.add(body) }] };
    if (method === "DELETE") return { run: async (documents) => [200, { deleted: await documents.deleteAll({ space }) }] };
    return null;
  }
  if (what === "settings") {
    if (method === "GET") return { run: async (documents) => [200, await documents.settings()] };
    if (method === "PUT") return { body: true, run: async (documents, body) => [200, await documents.turn((body as { on?: unknown } | null)?.on)] };
    return null;
  }
  if (method === "GET" && what === "search") return { question: query?.trim().slice(0, 500), run: async (documents, _body, vector) => [200, { sections: await documents.search({ query, space }, vector) }] };
  if (method === "GET" && what === "export") return { run: async (documents) => [200, await documents.export()] };
  if (method === "GET" && section !== undefined) return { run: async (documents) => [200, await documents.section(decodeSegment(section))] };
  if (method === "DELETE" && section === undefined) return { run: async (documents) => (await documents.delete(decodeSegment(what)), [204, null]) };
  return null;
}

type EndUserCall = { id: string | null; run: (endUsers: EndUsers, url: URL, body: unknown) => Promise<[number, unknown]> };
function endUserCall(method: string | undefined, path: string): EndUserCall | null {
  if (path === "/api/end-users" && method === "POST") {
    return { id: null, run: async (endUsers: EndUsers, _url: URL, body: unknown) => {
      const { endUser, created } = await endUsers.create((body as { id?: unknown } | null)?.id);
      return [created ? 201 : 200, endUser];
    } };
  }
  if (path === "/api/end-users" && method === "GET") {
    return { id: null, run: async (endUsers: EndUsers, url: URL) => {
      const limit = url.searchParams.get("limit");
      return [200, await endUsers.list({ after: url.searchParams.get("after") ?? undefined, limit: limit === null ? undefined : Number(limit) })];
    } };
  }
  const one = path.match(/^\/api\/end-users\/([^/]+)(?:\/(disable|enable|export))?$/);
  if (!one) return null;
  const id = decodeSegment(one[1]!), action = one[2];
  const found = <T>(value: T | null): T => {
    if (value === null) throw new NotFound(`No end user ${id}.`);
    return value;
  };
  if (method === "POST" && (action === "disable" || action === "enable")) {
    return { id, run: async (endUsers: EndUsers) => [200, found(await endUsers.setDisabled(id, action === "disable"))] };
  }
  if (method === "GET" && action === "export") return { id, run: async (endUsers: EndUsers) => [200, found(await endUsers.export(id))] };
  if (method === "GET" && !action) return { id, run: async (endUsers: EndUsers) => [200, found(await endUsers.get(id))] };
  if (method === "DELETE" && !action) {
    return { id, run: async (endUsers: EndUsers) => [200, { id, account: found(await endUsers.erase(id)), erased: true }] };
  }
  return null;
}

// A path segment with its percent-escapes decoded.
function decodeSegment(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new InvalidMemory("bad request path");
  }
}

// Only same-site paths, so the login form cannot be used to redirect elsewhere. Browsers read a backslash as a slash and
// drop tabs and newlines, so "/\host" and "/<tab>/host" name another site as "//host" does.
const safeNext = (next: string | null | undefined) => (next && /^\/(?![/\\])[\x21-\x7e]*$/.test(next) ? next : "/");
