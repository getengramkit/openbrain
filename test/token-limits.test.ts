import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { promisify } from "node:util";
import pg from "pg";
import { asViewer, hashToken } from "../src/accounts.ts";
import { agent, appUrl, clientToken, firstName, other, ownerUrl, token, webuiEmails, webuiToken, withServer, withTx } from "./helpers.ts";

// A tool's token can be limited to named spaces, each with read, tasks (read, and file new tasks) or write access.
// The database enforces it, on top of what the person may do. A tool without limits reaches all its person does.
const run = promisify(execFile);
const account = (...args: string[]) =>
  run(process.execPath, ["scripts/account.ts", ...args], { env: { ...process.env, OPENBRAIN_OWNER_URL: ownerUrl } });

const as = (who: string, headers: Record<string, string> = {}) => (base: string, path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: `Bearer ${who}`, "content-type": "application/json", ...headers } });
const person = as(token), tool = as(clientToken.token);
const post = (body: object) => ({ method: "POST", body: JSON.stringify(body) });
const note = (title: string, extra: object = {}) => post({ title, content: `${title}.`, kind: "fact", source: "test", ...extra });
const PROJECT = "limits-project";

// The script commits, so each test clears the limits it sets.
async function limited(name: string, client: string, access: string[], fn: () => Promise<void>) {
  await account("limit", name, "--client", client, ...access);
  try {
    await fn();
  } finally {
    await account("limit", name, "--client", client, "--clear");
  }
}

const makeProject = async (base: string) =>
  assert.equal((await person(base, "/api/spaces", post({ name: PROJECT, label: "Project" }))).status, 201);

test("a tool without limits writes to every space its person does", () =>
  withServer(async ({ base }) => {
    assert.equal((await tool(base, "/api/memories", note("Bins go out Monday", { space: "household" }))).status, 201);
  }));

test("a tool limited to household=tasks reads the household and files tasks there, but saves nothing else in it", () =>
  limited(firstName, clientToken.client, [`${firstName}=write`, "household=tasks"], () =>
    withServer(async ({ base }) => {
      const shared = await (await person(base, "/api/memories", note("Bins go out Monday", { space: "household" }))).json();
      assert.equal((await tool(base, `/api/memories/${shared.id}`)).status, 200);

      const refused = await tool(base, "/api/memories", note("A private matter", { space: "household" }));
      assert.equal(refused.status, 400);
      assert.match((await refused.json()).error, /limited/);
      assert.equal((await tool(base, `/api/memories/${shared.id}/supersede`, note("Bins go out Tuesday"))).status, 400);
      assert.equal((await tool(base, `/api/memories/${shared.id}/retract`, post({ reason: "no", source: "test" }))).status, 403);

      assert.equal((await tool(base, "/api/memories", note("Fix the NAS fan", { space: "household", kind: "task", tags: ["task", "open"] }))).status, 201);
      assert.equal((await (await tool(base, "/api/memories", note("Mine"))).json()).space, firstName);
    })));

test("a project's tool reaches only its project's space: not the person's own, the household, or another project", async () => {
  // The space must exist to be named in a limit, so this one is committed, and removed again below.
  await account("space", "add", PROJECT, firstName, "Project");
  try {
    await limited(firstName, clientToken.client, [`${PROJECT}=write`], () =>
      withServer(async ({ base }) => {
        const mine = await (await person(base, "/api/memories", note("Limits seed list"))).json();
        const shared = await (await person(base, "/api/memories", note("Limits seed shed", { space: "household" }))).json();
        const inProject = await (await person(base, "/api/memories", note("Limits seed bench", { space: PROJECT }))).json();

        for (const m of [mine, shared]) {
          assert.equal((await tool(base, `/api/memories/${m.id}`)).status, 404);
          assert.equal((await tool(base, `/api/memories/${m.id}/history`)).status, 404);
          assert.equal((await tool(base, `/api/memories/${m.id}/supersede`, note("Hijacked"))).status, 404);
        }
        const found = (await (await tool(base, "/api/memories?q=limits seed")).json()).map((m: { id: string }) => m.id);
        assert.deepEqual(found, [inProject.id]);
        assert.deepEqual(await (await tool(base, `/api/memories?space=${firstName}`)).json(), []);

        assert.equal((await tool(base, "/api/memories", note("No space named"))).status, 400, "its default, the person's own space, is out of reach");
        assert.equal((await tool(base, "/api/memories", note("Bench built", { space: PROJECT }))).status, 201);
        assert.deepEqual((await (await tool(base, "/api/spaces")).json()).spaces.map((s: { name: string }) => s.name), [PROJECT]);
      }));
  } finally {
    await clean(PROJECT);
  }
});

test("a read-only tool saves nothing, tasks included", () =>
  limited(firstName, clientToken.client, [`${firstName}=read`], () =>
    withServer(async ({ base }) => {
      const mine = await (await person(base, "/api/memories", note("Read me"))).json();
      assert.equal((await tool(base, `/api/memories/${mine.id}`)).status, 200);
      for (const kind of ["fact", "task"]) assert.equal((await tool(base, "/api/memories", note("Not saved", { kind }))).status, 400);
      assert.equal((await tool(base, `/api/memories/${mine.id}/supersede`, note("Not saved"))).status, 400);
    })));

test("a limited tool can't make or manage spaces, which would let it widen its own reach", () =>
  limited(firstName, clientToken.client, [`${firstName}=write`, "household=write"], () =>
    withServer(async ({ base }) => {
      await makeProject(base);
      assert.equal((await tool(base, "/api/spaces", post({ name: "limits-escape", label: "Escape" }))).status, 403);
      assert.equal((await tool(base, "/api/spaces/household/rename", post({ label: "Ours" }))).status, 403);
      assert.equal((await tool(base, `/api/spaces/${PROJECT}/members`, post({ name: other.name }))).status, 403);
      const { spaces } = await (await tool(base, "/api/spaces")).json();
      assert.deepEqual(spaces.map((s: { name: string }) => s.name), [firstName, "household"]);
      assert.ok(spaces.every((s: { canManage: boolean }) => !s.canManage));
    })));

test("limits only narrow: naming a space the person isn't in gives nothing", () =>
  limited(agent.name, agent.client, [`${agent.name}=write`, "household=write"], () =>
    withServer(async ({ base }) => {
      const shared = await (await person(base, "/api/memories", note("Alarm code location", { space: "household" }))).json();
      const bot = as(agent.token);
      assert.equal((await bot(base, `/api/memories/${shared.id}`)).status, 404);
      assert.equal((await bot(base, "/api/memories", note("A household fact", { space: "household" }))).status, 400);
    })));

test("Open WebUI's limits hold for whichever person it acts as, their own space meaning theirs", () =>
  limited(firstName, "open-webui", [`${firstName}=write`, "household=read"], () =>
    withServer(async ({ base }) => {
      const now = Math.floor(Date.now() / 1000);
      const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const unsigned = `${b64({ alg: "HS256" })}.${b64({ iss: "open-webui", email: webuiEmails.other, iat: now, exp: now + 300 })}`;
      const jwt = `${unsigned}.${createHmac("sha256", "webui-secret").update(unsigned).digest("base64url")}`;
      const webui = as(webuiToken, { "x-openwebui-user-jwt": jwt });
      const saved = await webui(base, "/api/memories", note("Theirs"));
      assert.equal(saved.status, 201);
      assert.equal((await saved.json()).space, other.name);
      assert.equal((await webui(base, "/api/memories", note("Shared by accident", { space: "household" }))).status, 400);
    }, { openWebuiJwtSecret: "webui-secret" })));

test("limits belong to the tool, so a new token for it keeps them", async () => {
  const client = "limits-rotated";
  try {
    await limited(other.name, client, [`${other.name}=read`], async () => {
      for (let i = 0; i < 2; i++) {
        const minted = (await account("token", other.name, "--client", client)).stdout.trim();
        await withServer(async ({ base }) => assert.equal((await as(minted)(base, "/api/memories", note("Not saved"))).status, 400));
      }
    });
  } finally {
    await owner((db) => db.query(`delete from client_token where client = $1`, [client]));
  }
});

test("a tool whose only space is deleted reaches nothing, not everything", async () => {
  await account("space", "add", PROJECT, firstName, "Project");
  try {
    await limited(firstName, clientToken.client, [`${PROJECT}=write`], async () => {
      await clean(PROJECT);
      await withServer(async ({ base }) => {
        await person(base, "/api/memories", note("Still private"));
        assert.deepEqual(await (await tool(base, "/api/memories")).json(), []);
        assert.equal((await tool(base, "/api/memories", note("Not saved"))).status, 400);
      });
    });
  } finally {
    await clean(PROJECT);
  }
});

test("the app role reads limits but can't change them", () =>
  withTx(appUrl, async (db) => {
    await db.query("select 1 from client_limit, client_access");
    for (const sql of [`delete from client_limit`, `insert into client_limit (account, client) values (1, 'x')`, `update client_access set access = 'write'`]) {
      await db.query("savepoint refused");
      await assert.rejects(db.query(sql), /permission denied/);
      await db.query("rollback to savepoint refused");
    }
  }));

test("the script refuses limits it can't apply, and lists those set", async () => {
  await assert.rejects(account("limit", firstName, "--client", clientToken.client), /space=access/i);
  await assert.rejects(account("limit", firstName, "--client", clientToken.client, "household=admin"), /read, tasks or write/);
  await assert.rejects(account("limit", firstName, "--client", clientToken.client, `${other.name}=read`), /no shared space/i);
  await assert.rejects(account("limit", "test-app", "--client", "test-app-client", "household=read"), /people and agents/i);
  await limited(firstName, clientToken.client, [`${firstName}=write`, "household=tasks"], async () => {
    const { stdout } = await account("limits");
    assert.match(stdout, new RegExp(clientToken.client));
    assert.match(stdout, /household=tasks/);
  });
});

const files = (path: string, content: string, space?: string) => post({ space, files: [{ path, content }] });
const listed = async (res: Response) => (await res.json()).documents.map((d: { path: string }) => d.path);

test("a limited tool finds, lists, reads and exports only the documents of the spaces it reaches", () =>
  limited(firstName, clientToken.client, ["household=read"], () =>
    withServer(async ({ base }) => {
      const docs = "/api/documents";
      assert.equal((await person(base, `${docs}/settings`, { method: "PUT", body: JSON.stringify({ on: true }) })).status, 200);
      for (const [path, space] of [["mine.md", undefined], ["shared.md", "household"]] as const) {
        assert.equal((await person(base, docs, files(path, "Restore the backups nightly", space))).status, 200);
      }
      const all = (await (await person(base, `${docs}/search?q=restore+backups`)).json()).sections;
      assert.deepEqual(all.map((s: { path: string }) => s.path).sort(), ["mine.md", "shared.md"]);
      const mine = all.find((s: { path: string }) => s.path === "mine.md");

      assert.deepEqual((await (await tool(base, `${docs}/search?q=restore+backups`)).json()).sections.map((s: { path: string }) => s.path), ["shared.md"]);
      assert.deepEqual(await listed(await tool(base, docs)), ["shared.md"]);
      assert.deepEqual(await listed(await tool(base, `${docs}/export`)), ["shared.md"]);
      assert.equal((await tool(base, `${docs}/sections/${mine.id}`)).status, 404);
      assert.equal((await tool(base, `${docs}/${mine.document}`, { method: "DELETE" })).status, 404);
    })));

test("a limited tool adds, replaces and deletes documents only where it may write", () =>
  limited(firstName, clientToken.client, [`${firstName}=write`, "household=tasks"], () =>
    withServer(async ({ base }) => {
      const docs = "/api/documents";
      await person(base, `${docs}/settings`, { method: "PUT", body: JSON.stringify({ on: true }) });
      await person(base, docs, files("shared.md", "The first version", "household"));
      const [shared] = (await (await tool(base, docs)).json()).documents;
      assert.equal(shared.canChange, false);

      for (const path of ["shared.md", "new.md"]) {
        const refused = await tool(base, docs, files(path, "Changed", "household"));
        assert.equal(refused.status, 400);
        assert.match((await refused.json()).error, /limited/);
      }
      assert.equal((await tool(base, `${docs}/${shared.id}`, { method: "DELETE" })).status, 403);

      for (const content of ["One", "Two"]) assert.equal((await tool(base, docs, files("mine.md", content))).status, 200);
      assert.deepEqual((await (await tool(base, docs, files("mine.md", "Three"))).json()).files.map((r: { result: string }) => r.result), ["replaced"]);
      assert.equal((await tool(base, docs, { method: "DELETE" })).status, 200);
      assert.deepEqual(await listed(await person(base, docs)), ["shared.md"], "deleting every document leaves those it may not write");
    })));

test("the database itself refuses a limited token's changes to documents outside its write access", () =>
  limited(firstName, clientToken.client, ["household=read"], () =>
    withTx(appUrl, async (db) => {
      await asViewer(db, 1);
      await db.query("select turn_documents(true)");
      const { rows: [household] } = await db.query("select id from account where kind = 'household'");
      const insert = "insert into document (owner, path, title, content, hash) values ($1, $2, 't', 'c', 'h') returning id";
      const { rows: [d] } = await db.query(insert, [household.id, "shared.md"]);
      const section = "insert into document_section (document, owner, position, path, title, heading, body) values ($1, $2, $3, 'shared.md', 't', '', 'b')";
      await db.query(section, [d.id, household.id, 0]);

      await asViewer(db, 1, hashToken(clientToken.token));
      assert.equal((await db.query("select 1 from document_section")).rowCount, 1);
      for (const [sql, params] of [[insert, [household.id, "new.md"]], [insert, [1, "own.md"]], [section, [d.id, household.id, 1]]] as [string, unknown[]][]) {
        await db.query("savepoint refused");
        await assert.rejects(db.query(sql, params), /row-level security/);
        await db.query("rollback to savepoint refused");
      }
      assert.equal((await db.query("update document set title = 'x'")).rowCount, 0);
      assert.equal((await db.query("delete from document_section")).rowCount, 0);
      assert.equal((await db.query("delete from document")).rowCount, 0);
    })));

test("a limited tool can't turn the brain's documents on or off, even the brain owner's", () =>
  limited(firstName, clientToken.client, [`${firstName}=write`, "household=write"], () =>
    withServer(async ({ base }) => {
      const turn = (on: boolean) => ({ method: "PUT", body: JSON.stringify({ on }) });
      assert.equal((await tool(base, "/api/documents/settings", turn(true))).status, 403);
      assert.equal((await person(base, "/api/documents/settings", turn(true))).status, 200);
      assert.equal((await (await tool(base, "/api/documents/settings")).json()).canChange, false);
      assert.equal((await tool(base, "/api/documents/settings", turn(false))).status, 403);
    })));

async function owner(fn: (db: pg.Client) => Promise<unknown>) {
  const db = new pg.Client({ connectionString: ownerUrl });
  await db.connect();
  try {
    await fn(db);
  } finally {
    await db.end();
  }
}
const clean = (space: string) => owner((db) => db.query(`delete from account where name = $1 and kind = 'space'`, [space]));
