// Manages the people who use this brain. Runs as the database owner, which the app never is.
//   npm run account -- list
//   npm run account -- add <name> [--household | --agent | --app]
//                                                     an agent is a chat model's own memory: client tokens only
//                                                     an app is a developer's key: client tokens only; it creates its
//                                                     own end users over HTTP (POST /api/end-users)
//   npm run account -- rename <name> <new-name>
//   npm run account -- token <name> [--from-env]      prints a new token once; --from-env keeps .env's OPENBRAIN_TOKEN
//   npm run --silent account -- token <name> --client <client>
//                                                     a token for one tool; stdout is only the token, so it can be piped
//                                                     into a secret store. Replaces that client's earlier token only.
//   npm run account -- revoke <name> --client <client>
//   npm run account -- limit <name> --client <client> <space>=<read|tasks|write>... | --clear
//                                                     limits that tool's tokens, now and later, to the spaces named (the
//                                                     account's own by its name): read; tasks, read and file new tasks;
//                                                     or write. Replaces its earlier limits; --clear lifts them
//   npm run account -- limits                         the tools with limits
//   npm run account -- remove <name>                  takes a person out of the brain: out of every shared space (the
//                                                     household too), their spaces to the brain owner, every token and
//                                                     sign-in ended; their account and what they wrote stay
//   npm run account -- password <name> [--from-env]   prompts without echo; --from-env keeps .env's DASHBOARD_PASSWORD_HASH
//   npm run account -- webui-email <name> <email|--clear>
//                                                     the email they sign in to Open WebUI with; its tool calls act as them
//   npm run account -- space list                     shared spaces: the households, and the spaces people made
//   npm run account -- space add <space> <manager> [label...]
//                                                     a shared space the manager (a person) runs, with them in it
//   npm run account -- space members <space> [<person>...]
//                                                     lists its members, after adding the people named
//   npm run account -- space rename <space> <label...>
//   npm run account -- space remove-member <space> <person>
//   npm run account -- space manager <space> <person>    hands the space to one of its members
//                                                     space commands act as the brain owner (or, for add, the manager),
//                                                     through the same database functions the API uses
// Connects to OPENBRAIN_OWNER_URL, else the compose database on localhost:5433. Tokens and passwords are stored
// only as hashes.

import { readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { hashPassword } from "../src/auth.ts";
import { hashToken } from "../src/accounts.ts";

function ask(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(prompt);
    stdin.setRawMode?.(true);
    stdin.resume();
    let value = "";
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode?.(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(value);
        }
        if (ch === "\u0003") process.exit(130);
        value = ch === "\u007f" ? value.slice(0, -1) : value + ch;
      }
    };
    stdin.on("data", onData);
  });
}

function setEnv(text: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  return pattern.test(text) ? text.replace(pattern, line) : `${text.trimEnd()}\n${line}\n`;
}

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const [command, name, third] = process.argv.slice(2);
const fromEnv = process.argv.includes("--from-env");
const clientAt = process.argv.indexOf("--client");
const client = clientAt > 0 ? (process.argv[clientAt + 1] ?? "") : undefined;
if (client !== undefined && !/^[a-z][a-z0-9_.-]{0,63}$/.test(client)) fail("Client names are lowercase letters, digits, ., _ and -.");
const ownerUrl = process.env.OPENBRAIN_OWNER_URL ?? `postgres://postgres:${process.env.POSTGRES_PASSWORD}@127.0.0.1:5433/openbrain`;
const db = new pg.Client({ connectionString: ownerUrl });
await db.connect();

// Runs one of the space functions (db/migrations/*_spaces.sql) as an account, so the script follows the same rules as
// the API. Their refusals are written for whoever asked, so they are shown as they are.
async function asAccount(viewer: string, sql: string, params: unknown[]) {
  await db.query("begin");
  try {
    await db.query("select set_config('openbrain.viewer', $1, true)", [viewer]);
    await db.query(sql, params);
    await db.query("commit");
  } catch (e) {
    await db.query("rollback");
    fail((e as Error).message);
  }
}

async function space(sub: string | undefined, [spaceName, ...rest]: string[]) {
  const words = rest.filter((w) => !w.startsWith("--"));
  if (sub === "list") {
    const { rows } = await db.query(
      `select s.name, s.label, s.kind, (select m.name from account m where m.id = s.manager) as manager,
              array_to_string(array(select a.name from space_member sm join account a on a.id = sm.member where sm.space = s.id
                                    order by a.name collate "C"), ', ') as members,
              (select count(*)::int from memory m where m.owner = s.id) as memories, s.archived_at is not null as archived
       from account s where s.kind in ('household', 'space') order by s.name collate "C"`,
    );
    return console.table(rows);
  }
  if (!spaceName) fail("Name a space (npm run account -- space list).");
  if (sub === "add") {
    const { rows: [manager] } = await db.query(`select id from account where name = $1 and kind = 'person'`, [words[0] ?? ""]);
    if (!manager) fail(`Name the person who manages ${spaceName}: space add <space> <manager> [label...].`);
    await asAccount(String(manager.id), `select create_space($1, $2)`, [spaceName, words.slice(1).join(" ") || spaceName]);
    return console.log(`Added space ${spaceName}, managed by ${words[0]}. Add people with: space members ${spaceName} <person>...`);
  }
  const { rows: [owner] } = await db.query(`select id from account where owns_brain`);
  if (!owner) fail("This brain has no owner (account.owns_brain); set one first.");
  const asOwner = (sql: string, params: unknown[]) => asAccount(String(owner.id), sql, params);
  if (sub === "members") {
    for (const person of words) await asOwner(`select add_space_member($1, $2)`, [spaceName, person]);
    await asOwner(`select space_for($1)`, [spaceName]);
    const { rows } = await db.query(
      `select a.name from space_member sm join account a on a.id = sm.member
       where sm.space = (select id from account where name = $1) order by a.name collate "C"`,
      [spaceName],
    );
    return console.log(rows.map((r) => r.name).join("\n"));
  }
  if (sub === "rename") {
    await asOwner(`select relabel_space($1, $2)`, [spaceName, words.join(" ")]);
    return console.log(`Relabelled ${spaceName}: ${words.join(" ")}`);
  }
  if (sub === "remove-member") {
    await asOwner(`select remove_space_member($1, $2)`, [spaceName, words[0] ?? ""]);
    return console.log(`Removed ${words[0]} from ${spaceName}; what they wrote there stays in it.`);
  }
  if (sub === "manager") {
    await asOwner(`select set_space_manager($1, $2)`, [spaceName, words[0] ?? ""]);
    return console.log(`${words[0]} now manages ${spaceName}.`);
  }
  fail("space list | add | members | rename | remove-member | manager (npm run account -- for usage).");
}

// Limits a tool to the spaces named, enforced by the database (db/migrations/*_token_limits.sql).
async function limit(person: string, tool: string, pairs: string[]) {
  const { rows: [a] } = await db.query(`select id, kind from account where name = $1`, [person]);
  if (a.kind !== "person" && a.kind !== "agent") fail("Only the tools of people and agents have limits.");
  if (!pairs.length) fail("Give at least one space=access (limit <name> --client <client> <space>=<read|tasks|write>...), or --clear.");
  const access: Array<[string | null, string]> = [];
  for (const pair of pairs) {
    const [spaceName, level] = pair.split("=");
    if (!["read", "tasks", "write"].includes(level ?? "")) fail(`${pair}: access is read, tasks or write.`);
    if (spaceName === person) {
      access.push([null, level!]);
      continue;
    }
    const { rows: [s] } = await db.query(`select id from account where name = $1 and kind in ('household', 'space')`, [spaceName]);
    if (!s) fail(`No shared space named ${spaceName} (npm run account -- space list).`);
    access.push([s.id, level!]);
  }
  await db.query("begin");
  await db.query(`delete from client_limit where account = $1 and client = $2`, [a.id, tool]);
  await db.query(`insert into client_limit (account, client) values ($1, $2)`, [a.id, tool]);
  for (const [s, level] of access) await db.query(`insert into client_access (account, client, space, access) values ($1, $2, $3, $4)`, [a.id, tool, s, level]);
  await db.query("commit");
  console.log(`${person}'s ${tool} now reaches only: ${pairs.join(", ")}.`);
}

const exists = async (n: string) => (await db.query(`select 1 from account where name = $1`, [n])).rowCount === 1;
const need = async (n: string | undefined) => {
  if (!n) fail("Name an account (npm run account -- list).");
  if (!(await exists(n!))) fail(`No account named ${n}.`);
  return n!;
};

try {
  if (command === "list") {
    // An app's end users can number in the thousands, so they are counted, not listed.
    const { rows } = await db.query(
      `select a.id, a.name, a.kind, a.removed_at is not null as removed, a.token_hash is not null as token, a.password_hash is not null as password,
              (select count(*)::int from memory m where m.owner = a.id) as memories,
              (select count(*)::int from account u where u.app = a.id) as end_users
       from account a where a.kind <> 'end_user' order by a.id`,
    );
    console.table(rows);
    const live = await db.query(
      `select a.name, t.client, t.created_at from client_token t join account a on a.id = t.account
       where t.revoked_at is null order by a.name, t.client`,
    );
    if (live.rowCount) console.table(live.rows);
  } else if (command === "add") {
    if (!name || !/^[a-z][a-z0-9_-]{0,31}$/.test(name)) fail("Names are lowercase letters, digits, _ and -.");
    if (/^eu-\d+$/.test(name)) fail("Names like eu-<number> are kept for end users.");
    const flag = ["household", "agent", "app"].find((k) => process.argv.includes(`--${k}`));
    const kind = flag ?? "person";
    // The id comes from account_id_seq, which end users are numbered from too.
    // A household's label starts as its name; people join it (and every household) by a database trigger.
    const { rows } = await db.query(
      `insert into account (name, kind, label) values ($1, $2, case when $2 = 'household' then initcap(translate($1, '-_', '  ')) end) returning id`,
      [name, kind],
    );
    const next = kind === "agent" || kind === "app" ? "Give it a client token next (token <name> --client <client>)." : "Give them a token and a password next.";
    console.log(`Added ${kind} ${name} (account ${rows[0].id}). ${next}`);
  } else if (command === "rename") {
    await need(name);
    if (!third || !/^[a-z][a-z0-9_-]{0,31}$/.test(third)) fail("Names are lowercase letters, digits, _ and -.");
    await db.query(`update account set name = $2 where name = $1`, [name, third]);
    console.log(`Renamed ${name} to ${third}.`);
  } else if (command === "token" && client !== undefined) {
    const person = await need(name);
    const { rows } = await db.query(`select id, kind, removed_at from account where name = $1`, [person]);
    if (rows[0].removed_at) fail(`${person} was removed from this brain and gets no tokens.`);
    if (rows[0].kind === "household" || rows[0].kind === "space") fail("Households and spaces cannot hold tokens; give each person one.");
    if (rows[0].kind === "end_user") fail("End users cannot hold tokens; their app acts for them.");
    const token = randomBytes(32).toString("hex");
    await db.query("begin");
    await db.query(`update client_token set revoked_at = now() where account = $1 and client = $2 and revoked_at is null`, [rows[0].id, client]);
    await db.query(`insert into client_token (token_hash, account, client) values ($1, $2, $3)`, [hashToken(token), rows[0].id, client]);
    await db.query("commit");
    // The note goes to stderr so stdout is the token alone, ready to pipe into a secret store.
    console.error(`New token for ${person} on ${client} (shown once; replaces only ${client}'s earlier token):`);
    console.log(token);
  } else if (command === "revoke" && client !== undefined) {
    const person = await need(name);
    const { rowCount } = await db.query(
      `update client_token set revoked_at = now()
       where account = (select id from account where name = $1) and client = $2 and revoked_at is null`,
      [person, client],
    );
    if (!rowCount) fail(`${person} has no live token for ${client}.`);
    console.log(`Revoked ${person}'s token for ${client}.`);
  } else if (command === "limit") {
    const person = await need(name);
    if (client === undefined) fail("Name the tool: limit <name> --client <client> <space>=<read|tasks|write>...");
    if (process.argv.includes("--clear")) {
      await db.query(`delete from client_limit where account = (select id from account where name = $1) and client = $2`, [person, client]);
      console.log(`${person}'s ${client} has no limits: it reaches every space ${person} does.`);
    } else {
      await limit(person, client!, process.argv.slice(4).filter((w) => w.includes("=")));
    }
  } else if (command === "limits") {
    const { rows } = await db.query(
      `select p.name, l.client, coalesce((select string_agg(coalesce(s.name, p.name) || '=' || a.access, ', ' order by s.name nulls first)
                 from client_access a left join account s on s.id = a.space where a.account = l.account and a.client = l.client), 'nothing') as reaches
       from client_limit l join account p on p.id = l.account order by p.name, l.client`,
    );
    console.table(rows);
  } else if (command === "remove") {
    const { rows: [owner] } = await db.query(`select id from account where owns_brain`);
    if (!owner) fail("This brain has no owner (account.owns_brain); set one first.");
    await asAccount(String(owner.id), `select remove_person($1)`, [name ?? ""]);
    console.log(`Removed ${name} from the brain: out of every shared space, signed out everywhere. What they wrote stays.`);
  } else if (command === "token") {
    await need(name);
    const { rows } = await db.query(`select kind, removed_at from account where name = $1`, [name]);
    if (rows[0].removed_at) fail(`${name} was removed from this brain and gets no tokens.`);
    if (rows[0].kind === "agent" || rows[0].kind === "app") fail(`${rows[0].kind === "app" ? "Apps" : "Agents"} sign in with client tokens only: token <name> --client <client>.`);
    const token = fromEnv ? (process.env.OPENBRAIN_TOKEN ?? fail("OPENBRAIN_TOKEN is not set in .env.")) : randomBytes(32).toString("hex");
    await db.query(`update account set token_hash = $2 where name = $1 and kind = 'person'`, [name, hashToken(token)]);
    if (fromEnv) console.log(`${name} now signs in with the OPENBRAIN_TOKEN in .env.`);
    else console.log(`${name}'s new token (shown once; any earlier token stops working):\n${token}`);
  } else if (command === "password") {
    await need(name);
    let hash: string;
    if (fromEnv) {
      hash = process.env.DASHBOARD_PASSWORD_HASH ?? fail("DASHBOARD_PASSWORD_HASH is not set in .env.");
    } else {
      const password = await ask(`New dashboard password for ${name}: `);
      if (password.length < 12) fail("Use at least 12 characters.");
      if ((await ask("Again: ")) !== password) fail("Passwords did not match.");
      hash = hashPassword(password);
    }
    await db.query(`update account set password_hash = $2 where name = $1 and kind = 'person'`, [name, hash]);
    let env = readFileSync(".env", "utf8");
    if (!/^SESSION_SECRET=.+$/m.test(env)) {
      env = setEnv(env, "SESSION_SECRET", randomBytes(32).toString("hex"));
      writeFileSync(".env", env, { mode: 0o600 });
      console.log("Added SESSION_SECRET to .env; restart the app: docker compose up -d app");
    }
    console.log(`Saved ${name}'s dashboard password.`);
  } else if (command === "webui-email") {
    const person = await need(name);
    const clear = third === "--clear";
    const email = clear ? null : (third ?? "").trim().toLowerCase();
    if (email !== null && !/^[^\s@]+@[^\s@]+$/.test(email)) fail("Give the email they sign in to Open WebUI with, or --clear.");
    const { rows } = await db.query(`select kind from account where name = $1`, [person]);
    if (rows[0].kind !== "person") fail("Households cannot sign in to Open WebUI; give each person their own email.");
    try {
      await db.query(`update account set webui_email = $2 where name = $1`, [person, email]);
    } catch (e) {
      if ((e as { code?: string }).code === "23505") fail(`Another account already has ${email}.`);
      throw e;
    }
    console.log(clear ? `Cleared ${person}'s Open WebUI email.` : `Open WebUI tool calls by ${email} now act as ${person}.`);
  } else if (command === "space") {
    await space(name, process.argv.slice(4));
  } else {
    fail(readFileSync(new URL(import.meta.url), "utf8").split("\n\n")[0]!);
  }
} finally {
  await db.end();
}
