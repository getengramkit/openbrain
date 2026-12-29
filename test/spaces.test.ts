import { test } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { agent, apps, firstName, other, ownerUrl, token, withServer, withTx } from "./helpers.ts";

// Shared spaces: a person makes one with a name, a label and members chosen from the brain's people, and manages it;
// the brain owner manages every space. Members read, write and supersede its memories; no one else sees it. A memory
// in a shared space is retracted only by the author of its first version, the space's manager or the brain owner, so
// superseding a memory never earns the right to retract it. The household is a shared space every person belongs to,
// and new people join it.

// Account 1 is the brain owner (the first person); helpers.ts commits a second person. These tests add more people
// inside a transaction as the database owner, then act as the app role, so everything rolls back.
const FIRST = 1, OTHER = other.id;

const as = (db: pg.Client, id: number | "") => db.query("select set_config('openbrain.viewer', $1, true)", [String(id)]);

async function people(db: pg.Client, ...names: string[]): Promise<number[]> {
  const ids: number[] = [];
  for (const name of names) ids.push(Number((await db.query(`insert into account (name, kind) values ($1, 'person') returning id`, [name])).rows[0].id));
  await db.query("set local role openbrain_app");
  return ids;
}

const spaceId = async (db: pg.Client, name: string) => Number((await db.query(`select id from account where name = $1`, [name])).rows[0].id);

async function remember(db: pg.Client, title: string, opts: { owner?: number; supersedes?: string; kind?: string } = {}) {
  const { rows } = await db.query(
    `insert into memory (title, content, kind, source, owner, supersedes)
     values ($1, 'content', $2, 'test', coalesce($3::bigint, viewer()), $4) returning id, owner`,
    [title, opts.kind ?? "fact", opts.owner ?? null, opts.supersedes ?? null],
  );
  return { id: rows[0].id as string, owner: Number(rows[0].owner) };
}

// An expected refusal, in a savepoint so the test transaction carries on after it.
async function refuses(db: pg.Client, run: () => Promise<unknown>, pattern: RegExp, message?: string) {
  await db.query("savepoint refused");
  await assert.rejects(run(), pattern, message);
  await db.query("rollback to savepoint refused");
}

const sees = async (db: pg.Client, id: string) => (await db.query(`select count(*)::int as n from memory where id = $1`, [id])).rows[0].n === 1;
const members = async (db: pg.Client, space: string) =>
  (await db.query(`select members from my_spaces() where name = $1`, [space])).rows[0]?.members ?? null;

test("a person makes a shared space with members; members read and write it, and no one else sees it", () =>
  withTx(ownerUrl, async (db) => {
    const [carol, dave] = await people(db, "carol", "dave");
    await as(db, OTHER);
    await db.query(`select create_space('garden', 'The garden', array['carol'])`);
    const garden = await spaceId(db, "garden");
    const m = await remember(db, "Tomatoes go in the south bed", { owner: garden });
    assert.equal(m.owner, garden);

    await as(db, carol!);
    assert.equal(await sees(db, m.id), true, "a member reads it");
    assert.equal((await remember(db, "Basil next to the tomatoes", { owner: garden })).owner, garden, "a member writes to it");

    for (const outsider of [dave!, FIRST]) {
      await as(db, outsider);
      assert.equal(await sees(db, m.id), false, "a person who is not a member does not see it, not even the brain owner");
      await refuses(db, () => remember(db, "Into the garden", { owner: garden }), /row-level security/);
    }
  }));

test("a private space is a space with only its maker in it", () =>
  withTx(ownerUrl, async (db) => {
    await people(db);
    await as(db, OTHER);
    await db.query(`select create_space('side-project', 'Side project')`);
    const m = await remember(db, "The side project uses SQLite", { owner: await spaceId(db, "side-project") });
    assert.deepEqual(await members(db, "side-project"), [other.name]);
    await as(db, FIRST);
    assert.equal(await sees(db, m.id), false);
  }));

test("agents, apps and end users never see a shared space or write to one", () =>
  withTx(ownerUrl, async (db) => {
    await people(db);
    await as(db, apps.first.id);
    const { rows: [eu] } = await db.query(`select account_id from create_end_user('space-test-user')`);
    await as(db, FIRST);
    await db.query(`select create_space('house-plans', 'House plans')`);
    const plans = await spaceId(db, "house-plans");
    const m = await remember(db, "Kitchen first", { owner: plans });
    const tagged = await db.query(`insert into memory (title, content, kind, source, owner, tags) values ('Readable', 'x', 'fact', 'test', $1, '{agent-readable}') returning id`, [plans]);
    for (const viewer of [agent.id, apps.first.id, Number(eu.account_id)]) {
      await as(db, viewer);
      assert.equal(await sees(db, m.id), false);
      assert.equal(await sees(db, tagged.rows[0].id), false, "agent-readable reaches agents only in the household");
      await refuses(db, () => remember(db, "Into the plans", { owner: plans, kind: "task" }), /row-level security/);
      await refuses(db, () => db.query(`select create_space('bot-space', 'Bot space')`), /only a person/);
      assert.deepEqual((await db.query(`select name from my_spaces() where role <> 'own'`)).rows, []);
    }
  }));

test("the maker manages the space; other members can't, and the brain owner manages every space", () =>
  withTx(ownerUrl, async (db) => {
    const [carol, dave] = await people(db, "carol", "dave");
    await as(db, OTHER);
    await db.query(`select create_space('garden', 'The garden', array['carol'])`);
    await db.query(`select relabel_space('garden', 'Garden 2027')`);
    await db.query(`select add_space_member('garden', 'dave')`);
    assert.deepEqual(await members(db, "garden"), ["carol", "dave", other.name]);

    await as(db, carol!);
    await refuses(db, () => db.query(`select relabel_space('garden', 'Mine now')`), /manager or the brain owner/);
    await refuses(db, () => db.query(`select add_space_member('garden', '${firstName}')`), /manager or the brain owner/);
    await refuses(db, () => db.query(`select remove_space_member('garden', 'dave')`), /manager or the brain owner/);
    await refuses(db, () => db.query(`select archive_space('garden', true)`), /manager or the brain owner/);

    await as(db, FIRST);
    await db.query(`select relabel_space('garden', 'Community garden')`);
    await db.query(`select remove_space_member('garden', 'dave')`);
    await as(db, OTHER);
    const [row] = (await db.query(`select label, role, manager, members, can_manage from my_spaces() where name = 'garden'`)).rows;
    assert.deepEqual(row, { label: "Community garden", role: "manager", manager: other.name, members: ["carol", other.name], can_manage: true });
    await as(db, dave!);
    assert.deepEqual((await db.query(`select name from my_spaces() where name = 'garden'`)).rows, [], "a removed member no longer lists it");
  }));

test("the brain owner lists every space, and a person lists their own space and the ones they are in", () =>
  withTx(ownerUrl, async (db) => {
    await people(db, "carol");
    await as(db, OTHER);
    await db.query(`select create_space('garden', 'The garden', array['carol'])`);
    const list = (await db.query(`select name, label, kind, role, can_manage from my_spaces()`)).rows;
    assert.deepEqual(list, [
      { name: other.name, label: null, kind: "personal", role: "own", can_manage: false },
      { name: "garden", label: "The garden", kind: "space", role: "manager", can_manage: true },
      { name: "household", label: "Household", kind: "household", role: "member", can_manage: false },
    ]);
    await as(db, FIRST);
    assert.deepEqual((await db.query(`select name, role, can_manage from my_spaces() where name in ('garden', 'household')`)).rows, [
      { name: "garden", role: "admin", can_manage: true },
      { name: "household", role: "member", can_manage: true },
    ]);
  }));

test("each space a person reads counts its current memories; the brain owner gets no count for a space they aren't in", () =>
  withTx(ownerUrl, async (db) => {
    const [carol] = await people(db, "carol");
    await as(db, OTHER);
    await db.query(`select create_space('garden', 'The garden', array['carol'])`);
    const garden = await spaceId(db, "garden");
    const kept = await remember(db, "Tomatoes", { owner: garden });
    const replaced = await remember(db, "Basil", { owner: garden });
    await remember(db, "Basil, by the door", { owner: garden, supersedes: replaced.id });
    const dropped = await remember(db, "Weeds", { owner: garden });
    await remember(db, "Not weeds", { owner: garden, supersedes: dropped.id, kind: "retraction" });
    await remember(db, "My own note");
    assert.ok(kept.id);
    const counts = async () => Object.fromEntries((await db.query(`select name, memories from my_spaces()`)).rows.map((r) => [r.name, r.memories]));
    const mine = await counts();
    assert.equal(mine.garden, 2, "current memories only: a new version replaces the old, a retraction removes one");
    assert.equal(mine[other.name], 1);
    await as(db, carol!);
    assert.equal((await counts()).garden, 2, "every member sees the same count");
    await as(db, FIRST);
    assert.equal((await counts()).garden, null, "the brain owner manages it without reading it, so no count");
  }));

test("a removed member stops seeing the space, and what they wrote there stays in it", () =>
  withTx(ownerUrl, async (db) => {
    const [carol] = await people(db, "carol");
    await as(db, OTHER);
    await db.query(`select create_space('garden', 'The garden', array['carol'])`);
    const garden = await spaceId(db, "garden");
    await as(db, carol!);
    const m = await remember(db, "Carol's compost recipe", { owner: garden });
    await as(db, OTHER);
    await db.query(`select remove_space_member('garden', 'carol')`);
    assert.equal(await sees(db, m.id), true, "it stays in the space");
    await as(db, carol!);
    assert.equal(await sees(db, m.id), false);
    await refuses(db, () => remember(db, "Back in", { owner: garden }), /row-level security/);
  }));

test("a member can leave a space, but its manager can't be removed from it", () =>
  withTx(ownerUrl, async (db) => {
    const [carol] = await people(db, "carol");
    await as(db, OTHER);
    await db.query(`select create_space('garden', 'The garden', array['carol'])`);
    await refuses(db, () => db.query(`select remove_space_member('garden', '${other.name}')`), /manager/);
    await as(db, FIRST);
    await refuses(db, () => db.query(`select remove_space_member('garden', '${other.name}')`), /manager/);
    await as(db, carol!);
    await db.query(`select remove_space_member('garden', 'carol')`);
    await as(db, OTHER);
    assert.deepEqual(await members(db, "garden"), [other.name]);
  }));

test("the manager hands the space to another member and may then leave; the brain owner can make any member its manager", () =>
  withTx(ownerUrl, async (db) => {
    const [carol, dave] = await people(db, "carol", "dave");
    await as(db, carol!);
    await db.query(`select create_space('garden', 'The garden', array['dave', '${other.name}'])`);
    const manager = async () => (await db.query(`select manager from my_spaces() where name = 'garden'`)).rows[0].manager;

    await as(db, dave!);
    await refuses(db, () => db.query(`select set_space_manager('garden', 'dave')`), /manager or the brain owner/, "a member can't take it");
    await as(db, carol!);
    await refuses(db, () => db.query(`select set_space_manager('garden', '${firstName}')`), /member/, "only to a member");
    await db.query(`select set_space_manager('garden', 'dave')`);
    assert.equal(await manager(), "dave");
    await db.query(`select remove_space_member('garden', 'carol')`);
    assert.deepEqual(await members(db, "garden"), null, "the old manager left");
    await refuses(db, () => db.query(`select set_space_manager('garden', 'carol')`), /no space named/);

    await as(db, FIRST);
    await db.query(`select set_space_manager('garden', '${other.name}')`);
    assert.equal(await manager(), other.name, "the brain owner sets any member, from outside the space");
    await as(db, dave!);
    await db.query(`select remove_space_member('garden', 'dave')`);
    await as(db, FIRST);
    await refuses(db, () => db.query(`select set_space_manager('household', '${firstName}')`), /household/, "the household has no manager");
  }));

test("in a shared space any member supersedes a memory; only its first author, the manager or the brain owner retracts it", () =>
  withTx(ownerUrl, async (db) => {
    const [carol, dave] = await people(db, "carol", "dave");
    await as(db, carol!);
    await db.query(`select create_space('garden', 'The garden', array['dave', '${firstName}', '${other.name}'])`);
    const garden = await spaceId(db, "garden");

    await as(db, dave!);
    const m = await remember(db, "Water at 6am", { owner: garden });
    await as(db, OTHER);
    const edited = await remember(db, "Water at 7am", { supersedes: m.id });
    assert.equal(edited.owner, garden, "another member supersedes it, and it stays in the space");
    await refuses(db, () => remember(db, "Retracted", { supersedes: edited.id, kind: "retraction" }), /row-level security/,
      "superseding it doesn't let them retract it");

    await as(db, dave!);
    await db.query("savepoint author");
    assert.ok((await remember(db, "Retracted", { supersedes: edited.id, kind: "retraction" })).id, "the first author retracts the current version");
    await db.query("rollback to savepoint author");
    await as(db, carol!);
    await db.query("savepoint manager");
    assert.ok((await remember(db, "Retracted", { supersedes: edited.id, kind: "retraction" })).id, "the manager may");
    await db.query("rollback to savepoint manager");
    await as(db, FIRST);
    assert.equal((await remember(db, "Retracted", { supersedes: edited.id, kind: "retraction" })).owner, garden, "the brain owner may");
  }));

test("the bypass fails: a member who supersedes someone's memory, then supersedes it again, still can't retract it", () =>
  withTx(ownerUrl, async (db) => {
    const [carol, dave] = await people(db, "carol", "dave");
    await as(db, carol!);
    await db.query(`select create_space('garden', 'The garden', array['dave'])`);
    const garden = await spaceId(db, "garden");
    const m = await remember(db, "Compost on Sundays", { owner: garden });
    await as(db, dave!);
    const v2 = await remember(db, "Compost on Saturdays", { supersedes: m.id });
    const v3 = await remember(db, "Compost on Fridays", { supersedes: v2.id });
    assert.equal((await db.query(`select author from memory where id = $1`, [v3.id])).rows[0].author, String(dave), "dave wrote the current version");
    await refuses(db, () => remember(db, "Retracted", { supersedes: v3.id, kind: "retraction" }), /row-level security/);
    // dave's own memory is his to retract, even after carol changed it.
    const his = await remember(db, "Turn the pile weekly", { owner: garden });
    await as(db, carol!);
    const changed = await remember(db, "Turn the pile twice a week", { supersedes: his.id });
    await as(db, dave!);
    assert.ok((await remember(db, "Retracted", { supersedes: changed.id, kind: "retraction" })).id);
  }));

test("in the household any person supersedes a memory; only its first author or the brain owner retracts it", () =>
  withTx(ownerUrl, async (db) => {
    const [carol] = await people(db, "carol");
    const household = await spaceId(db, "household");
    await as(db, OTHER);
    const m = await remember(db, "Bins go out on Tuesday", { owner: household });
    await as(db, carol!);
    assert.equal(await sees(db, m.id), true);
    const v2 = await remember(db, "Bins go out on Wednesday", { supersedes: m.id });
    assert.equal(v2.owner, household);
    await refuses(db, () => remember(db, "Retracted", { supersedes: v2.id, kind: "retraction" }), /row-level security/);
    await as(db, FIRST);
    assert.equal((await remember(db, "Retracted", { supersedes: v2.id, kind: "retraction" })).owner, household);
  }));

test("in a person's own space only they supersede or retract", () =>
  withTx(ownerUrl, async (db) => {
    await people(db);
    await as(db, OTHER);
    const m = await remember(db, "My locker code is in 1Password");
    await as(db, FIRST);
    assert.equal(await sees(db, m.id), false, "the brain owner doesn't read it");
    await refuses(db, () => remember(db, "Retracted", { supersedes: m.id, kind: "retraction" }), /row-level security/);
  }));

test("every person is in the household, and a new person joins it", () =>
  withTx(ownerUrl, async (db) => {
    const all = (await db.query(`select name from account where kind = 'person' order by name`)).rows.map((r) => r.name);
    const [erin] = await people(db, "erin");
    await as(db, FIRST);
    assert.deepEqual(await members(db, "household"), [...all, "erin"].sort());
    await as(db, erin!);
    assert.equal((await db.query(`select role from my_spaces() where name = 'household'`)).rows[0].role, "member");
  }));

test("the household keeps its name: its label can change, and it is never archived or deleted", () =>
  withTx(ownerUrl, async (db) => {
    await people(db);
    await as(db, OTHER);
    await refuses(db, () => db.query(`select relabel_space('household', 'Our place')`), /manager or the brain owner/);
    await as(db, FIRST);
    await db.query(`select relabel_space('household', 'Our place')`);
    assert.equal((await db.query(`select label from my_spaces() where name = 'household'`)).rows[0].label, "Our place");
    await refuses(db, () => db.query(`select archive_space('household', true)`), /household/);
    await refuses(db, () => db.query(`select delete_space('household')`), /household/);
  }));

test("an archived space is read-only; a space is deleted only while it holds no memories", () =>
  withTx(ownerUrl, async (db) => {
    await people(db);
    await as(db, OTHER);
    await db.query(`select create_space('garden', 'The garden')`);
    await db.query(`select create_space('empty', 'Nothing here')`);
    const garden = await spaceId(db, "garden");
    const m = await remember(db, "Plant garlic in October", { owner: garden });
    await refuses(db, () => db.query(`select delete_space('garden')`), /holds memories/);
    await db.query(`select archive_space('garden', true)`);
    assert.equal(await sees(db, m.id), true, "still readable");
    await refuses(db, () => remember(db, "Plant onions too", { owner: garden }), /row-level security/);
    await refuses(db, () => remember(db, "Plant garlic in November", { supersedes: m.id }), /row-level security/);
    assert.equal((await db.query(`select archived from my_spaces() where name = 'garden'`)).rows[0].archived, true);
    await db.query(`select archive_space('garden', false)`);
    assert.ok((await remember(db, "Plant onions too", { owner: garden })).id);

    await db.query(`select delete_space('empty')`);
    assert.deepEqual((await db.query(`select name from my_spaces() where name = 'empty'`)).rows, []);
    assert.equal((await db.query(`select count(*)::int as n from account where name = 'empty'`)).rows[0].n, 0);
  }));

test("a space name is a lowercase slug no account has; a label is 1 to 100 characters; members are people", () =>
  withTx(ownerUrl, async (db) => {
    await people(db);
    await as(db, OTHER);
    for (const name of ["Garden", "has space", "eu-12", ""]) {
      await refuses(db, () => db.query(`select create_space($1, 'Label')`, [name]), /name/, name);
    }
    await refuses(db, () => db.query(`select create_space('household', 'Again')`), /taken/);
    await refuses(db, () => db.query(`select create_space($1, 'Taken')`, [firstName]), /taken/);
    await refuses(db, () => db.query(`select create_space('garden', '')`), /label/);
    await refuses(db, () => db.query(`select create_space('garden', $1)`, ["x".repeat(101)]), /label/);
    await refuses(db, () => db.query(`select create_space('garden', 'Garden', array[$1])`, [agent.name]), /no person/);
    await refuses(db, () => db.query(`select create_space('garden', 'Garden', array['nobody'])`), /no person/);
    await db.query(`select create_space('garden', 'Garden')`);
    await refuses(db, () => db.query(`select add_space_member('garden', $1)`, [apps.first.name]), /no person/);
  }));

test("a space someone can't see is answered as missing, so its name and members stay private", () =>
  withTx(ownerUrl, async (db) => {
    const [carol] = await people(db, "carol");
    await as(db, OTHER);
    await db.query(`select create_space('secret-plans', 'Secret plans')`);
    await as(db, carol!);
    for (const call of [`relabel_space('secret-plans', 'x')`, `add_space_member('secret-plans', 'carol')`, `archive_space('secret-plans', true)`, `delete_space('secret-plans')`]) {
      await refuses(db, () => db.query(`select ${call}`), /no space named secret-plans/, call);
    }
  }));

test("the app role reads memberships but changes them only through the space functions", () =>
  withTx(ownerUrl, async (db) => {
    await people(db);
    await refuses(db, () => db.query(`insert into space_member (space, member) values (2, 1)`), /permission denied/);
    await refuses(db, () => db.query(`delete from space_member`), /permission denied/);
    await refuses(db, () => db.query(`update account set label = 'x' where name = 'household'`), /permission denied/);
  }));

// Over HTTP: what engramkit and other clients call.
const api = (who: string) => (base: string, path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { authorization: `Bearer ${who}`, "content-type": "application/json", ...init.headers } });
const first = api(token), second = api(other.token);
const post = (body: object) => ({ method: "POST", body: JSON.stringify(body) });
const note = (title: string, extra: object = {}) => post({ title, content: `${title}.`, kind: "fact", source: "test", ...extra });

test("REST: list, create, relabel, add and remove members, archive and delete spaces", () =>
  withServer(async ({ base }) => {
    const made = await second(base, "/api/spaces", post({ name: "garden", label: "The garden", members: [firstName] }));
    assert.equal(made.status, 201);
    assert.deepEqual(await made.json(), {
      name: "garden", label: "The garden", kind: "space", role: "manager", manager: other.name, members: [other.name, firstName].sort(), archived: false, canManage: true, memories: 0,
    });
    assert.equal((await second(base, "/api/spaces", post({ name: "garden", label: "Again" }))).status, 409);
    assert.equal((await second(base, "/api/spaces", post({ name: "Bad Name", label: "x" }))).status, 400);
    assert.equal((await second(base, "/api/spaces", post({ name: "garden2" }))).status, 400);

    const list = await (await second(base, "/api/spaces")).json();
    assert.deepEqual(list.spaces.map((s: { name: string; role: string }) => [s.name, s.role]), [[other.name, "own"], ["garden", "manager"], ["household", "member"]]);
    assert.equal((await (await second(base, "/api/spaces/garden")).json()).label, "The garden");
    assert.equal((await second(base, "/api/spaces/nowhere")).status, 404);

    const relabelled = await second(base, "/api/spaces/garden/rename", post({ label: "Garden 2027" }));
    assert.equal((await relabelled.json()).label, "Garden 2027");
    assert.equal((await second(base, "/api/spaces/garden/members", post({ name: "nobody" }))).status, 400);

    const removed = await second(base, `/api/spaces/garden/members/${firstName}`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.deepEqual((await removed.json()).members, [other.name]);
    const asOwner = await (await first(base, "/api/spaces/garden")).json();
    assert.deepEqual([asOwner.role, asOwner.canManage, asOwner.memories], ["admin", true, null], "removed, the brain owner still manages it from outside, without a count");
    const added = await second(base, "/api/spaces/garden/members", post({ name: firstName }));
    assert.deepEqual((await added.json()).members, [other.name, firstName].sort());

    assert.equal((await (await second(base, "/api/spaces/garden/archive", { method: "POST" })).json()).archived, true);
    assert.equal((await (await second(base, "/api/spaces/garden/unarchive", { method: "POST" })).json()).archived, false);
    assert.equal((await second(base, "/api/spaces/garden", { method: "DELETE" })).status, 204);
    assert.equal((await second(base, "/api/spaces/garden")).status, 404);
  }));

test("REST: the manager hands a space to another member, who then manages it", () =>
  withServer(async ({ base }) => {
    await second(base, "/api/spaces", post({ name: "garden", label: "The garden", members: [firstName] }));
    assert.equal((await first(base, "/api/spaces/garden/rename", post({ label: "Mine now" }))).status, 200, "the brain owner manages every space");
    assert.equal((await second(base, "/api/spaces/garden/manager", post({ name: "nobody" }))).status, 400);
    const handed = await second(base, "/api/spaces/garden/manager", post({ name: firstName }));
    assert.equal(handed.status, 200);
    assert.deepEqual(await handed.json().then((s: any) => [s.manager, s.role, s.canManage]), [firstName, "member", false]);
    assert.equal((await second(base, "/api/spaces/garden/manager", post({ name: other.name }))).status, 403, "no longer theirs to hand on");
    assert.equal((await second(base, `/api/spaces/garden/members/${other.name}`, { method: "DELETE" })).status, 204, "and they may leave");
  }));

test("REST: a member who doesn't manage a space is refused with 403, and a space they can't see is 404", () =>
  withServer(async ({ base }) => {
    await second(base, "/api/spaces", post({ name: "private-notes", label: "Private notes" }));
    await first(base, "/api/spaces", post({ name: "shared-plans", label: "Shared plans", members: [other.name] }));
    assert.equal((await second(base, "/api/spaces/shared-plans/rename", post({ label: "Taken over" }))).status, 403);
    assert.equal((await second(base, `/api/spaces/shared-plans/members/${firstName}`, { method: "DELETE" })).status, 403);
    // The brain owner manages every space, the ones they are not in too.
    assert.equal((await first(base, "/api/spaces/private-notes/rename", post({ label: "Renamed by the owner" }))).status, 200);
    // An end user of an app has its own space only, and makes none.
    await api(apps.first.token)(base, "/api/end-users", post({ id: "space-test-user" }));
    const endUser = (path: string, init: RequestInit = {}) => api(apps.first.token)(base, path, { ...init, headers: { "x-end-user": "space-test-user" } });
    assert.deepEqual((await (await endUser("/api/spaces")).json()).spaces.map((s: { role: string }) => s.role), ["own"]);
    assert.equal((await endUser("/api/spaces", post({ name: "eu-space", label: "No" }))).status, 403);
  }));

test("REST: memories go to any space the caller is in, a search narrows to one; any member supersedes, only the first author retracts", () =>
  withServer(async ({ base }) => {
    await first(base, "/api/spaces", post({ name: "garden", label: "The garden", members: [other.name] }));
    const theirs = await (await second(base, "/api/memories", note("Mulch the beds", { space: "garden" }))).json();
    assert.equal(theirs.space, "garden");
    const mine = await (await first(base, "/api/memories", note("Mulch is in the shed", { space: "garden" }))).json();
    const ids = async (who: typeof first, path: string) => (await (await who(base, path)).json()).map((m: { id: string }) => m.id).sort();
    assert.deepEqual(await ids(second, "/api/memories?space=garden"), [theirs.id, mine.id].sort());
    assert.deepEqual(await ids(second, "/api/memories?q=mulch&space=garden"), [theirs.id, mine.id].sort());

    const edited = await second(base, `/api/memories/${mine.id}/supersede`, note("Mulch is in the garage"));
    assert.equal(edited.status, 201, "a member supersedes someone else's memory");
    const head = await edited.json();
    const refused = await second(base, `/api/memories/${head.id}/retract`, post({ reason: "wrong", source: "test" }));
    assert.equal(refused.status, 403, "but superseding it doesn't let them retract it");
    assert.match((await refused.json()).error, /first version/);
    assert.equal((await second(base, `/api/memories/${theirs.id}/retract`, post({ reason: "done", source: "test" }))).status, 201, "their own they may");
    assert.equal((await first(base, `/api/memories/${head.id}/retract`, post({ reason: "wrong", source: "test" }))).status, 201, "the first author may");

    await second(base, "/api/spaces", post({ name: "solo", label: "Solo" }));
    assert.equal((await first(base, "/api/memories", note("Into solo", { space: "solo" }))).status, 400, "not a member");
  }));

test("MCP: list_spaces lists the caller's spaces, and search_memories narrows to one", () =>
  withServer(async ({ base }) => {
    await first(base, "/api/spaces", post({ name: "garden", label: "The garden" }));
    const m = await (await first(base, "/api/memories", note("Seeds arrive in February", { space: "garden" }))).json();
    await first(base, "/api/memories", note("Seeds for the office plant"));
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    try {
      const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as any).structuredContent;
      const { spaces } = await call("list_spaces", {});
      assert.deepEqual(spaces.map((s: { name: string }) => s.name), [firstName, "garden", "household"]);
      const found = await call("search_memories", { query: "seeds", space: "garden" });
      assert.deepEqual(found.memories.map((x: { id: string }) => x.id), [m.id]);
    } finally {
      await client.close();
    }
  }));
