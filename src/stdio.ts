import pg from "pg";
import { Accounts, hashToken, poolOpen } from "./accounts.ts";
import { embedderFromEnv } from "./embeddings.ts";
import { Events } from "./events.ts";
import { toolLogger } from "./http.ts";
import { errorText, exitOnUncaught } from "./log.ts";
import { createMcpServer, taskHostsFromEnv } from "./mcp.ts";
import { embedQuery, Forbidden, Memories } from "./memory.ts";
import { OPENWEBUI_CLIENT } from "./openwebui.ts";
import { stdioUntilClosed } from "./stdio-transport.ts";

// The MCP server over stdin and stdout, for a client that starts its servers itself: one person, the one OPENBRAIN_TOKEN
// signs in, on the database at DATABASE_URL. stdout carries only MCP messages. Searches match by
// meaning only with an embedder set (OLLAMA_URL), and only memories the HTTP server (src/server.ts), on the same database,
// has embedded: nothing is embedded here.
exitOnUncaught();

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const token = required("OPENBRAIN_TOKEN");
const pool = new pg.Pool({ connectionString: required("DATABASE_URL"), max: 2, connectionTimeoutMillis: 3000 });
pool.on("error", (e) => console.error(`idle database connection failed: ${errorText(e)}`));
const accounts = new Accounts(pool);
const open = poolOpen(pool);
const embedder = embedderFromEnv(process.env);
const minSimilarity = process.env.MIN_SIMILARITY ? Number(process.env.MIN_SIMILARITY) : undefined;

const server = createMcpServer({
  // Signed in on every call, so a token revoked while the client runs stops working, as over HTTP.
  scope: async (run) => {
    const account = await accounts.byToken(token);
    if (!account) throw new Forbidden("OPENBRAIN_TOKEN: no account has this token");
    if (account.kind === "app") throw new Forbidden("OPENBRAIN_TOKEN: an app's key acts for its end users, over HTTP only");
    // Everyone in an Open WebUI shares its token, and only the HTTP server can tell them apart.
    if (account.client === OPENWEBUI_CLIENT) throw new Forbidden("OPENBRAIN_TOKEN: Open WebUI's token works over HTTP only");
    const client = account.client ?? "stdio";
    return open(account.id, (db) => run(new Memories(db, { embedder, minSimilarity, client }), toolLogger(new Events(db), client)), hashToken(token));
  },
  embedQuery: (query) => embedQuery({ embedder }, query),
  taskHosts: taskHostsFromEnv(process.env),
});
await server.connect(stdioUntilClosed());
