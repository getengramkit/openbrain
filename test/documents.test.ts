import { test } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { documentAllowanceFromEnv, Documents, embedSections, MAX_SECTION, sectionLimitFromEnv, splitDocument } from "../src/documents.ts";
import { embedWhenNew, toVector, type Embedder, type Scope } from "../src/embeddings.ts";
import { Forbidden, InvalidMemory, NotFound } from "../src/memory.ts";
import { Spaces } from "../src/spaces.ts";
import { agent, apps, appUrl, fake, other, ownerUrl, token, withServer, withTx } from "./helpers.ts";

// Documents: files a person adds for reference, split into sections that search finds by words and by meaning. Off
// until the brain owner turns them on. Unlike memories they can be replaced and deleted. Row-level security shows a
// document to the same people as a memory in its space.

const FIRST = 1, OTHER = other.id;
const as = (db: pg.Client, id: number | "") => db.query("select set_config('openbrain.viewer', $1, true)", [String(id)]);

// A transaction as the app with documents on, as the first person (the brain owner).
const withDocuments = (fn: (docs: Documents, db: pg.Client) => Promise<void>) =>
  withTx(appUrl, async (db) => {
    const docs = new Documents(db);
    await docs.turn(true);
    await fn(docs, db);
  });

const file = (path: string, content: string) => ({ path, content });
const add = (docs: Documents, path: string, content: string, space?: string) => docs.add({ space, files: [file(path, content)] });
const paths = async (docs: Documents) => (await docs.list()).documents.map((d) => d.path);

async function refuses(db: pg.Client, run: () => Promise<unknown>, expected: any, message?: string) {
  await db.query("savepoint refused");
  await assert.rejects(run(), expected, message);
  await db.query("rollback to savepoint refused");
}

// Unit vectors at a chosen similarity to the question, which is the first axis.
const at = (similarity: number) => [similarity, Math.sqrt(1 - similarity ** 2), ...Array(766).fill(0)];
const QUESTION = toVector(at(1));
const embedWith = (db: pg.Client, vectorFor: (text: string) => number[]) => {
  const embedder: Embedder = { model: "nomic-embed-text", embed: async (texts) => texts.map(vectorFor) };
  return embedSections((fn) => fn(db), embedder);
};

test("a document splits at headings, never at a # inside a code block", () => {
  const { title, sections } = splitDocument("runbooks/backups.md", [
    "---", "title: Backup runbook", "owner: ops", "---", "Before the headings.", "", "# Backups", "", "Nightly at two.", "",
    "```sh", "# not a heading", "~~~", "restore.sh", "```", "", "## Restoring ##", "Stop the app."].join("\r\n"));
  assert.equal(title, "Backup runbook");
  assert.deepEqual(sections, [
    { heading: "", body: "Before the headings." },
    { heading: "Backups", body: "Nightly at two.\n\n```sh\n# not a heading\n~~~\nrestore.sh\n```" },
    { heading: "Restoring", body: "Stop the app." },
  ]);
});

test("a title comes from the first heading, else the file's name; a text file has no headings", () => {
  assert.equal(splitDocument("a/b.md", "# The plan\nx").title, "The plan");
  assert.equal(splitDocument("a/b.md", "## Closed ##  \nx").title, "Closed");
  assert.equal(splitDocument("a/b.md", "## New in C#\nx").title, "New in C#");
  assert.equal(splitDocument("a/b.md", "---\ntitle: 'It''s here'  \n---\nx").title, "It''s here");
  // Nothing else is answered while a file is split, so a line written to be slow to read can't be.
  const start = performance.now();
  splitDocument("a/b.md", `# a${" ".repeat(1_000_000)}b\nx`);
  splitDocument("a/b.md", `---\ntitle: a${" ".repeat(1_000_000)}b\n---\nx`);
  assert.ok(performance.now() - start < 2000);
  assert.equal(splitDocument("a/b.md", "x").title, "b.md");
  assert.deepEqual(splitDocument("a/b.txt", "# x\ny"), { title: "b.txt", sections: [{ heading: "", body: "# x\ny" }] });
});

test("a long section splits between paragraphs, and a long paragraph by length without losing text", () => {
  const paragraph = "word ".repeat(300).trim();
  const long = splitDocument("a.md", `# H\n${paragraph}\n\n${paragraph}`).sections;
  assert.deepEqual(long, [{ heading: "H", body: paragraph }, { heading: "H", body: paragraph }]);
  const solid = "😀".repeat(MAX_SECTION);
  const parts = splitDocument("a.md", solid).sections.map((s) => s.body);
  assert.ok(parts.every((p) => p.length <= MAX_SECTION && p.isWellFormed()), "no part is too long or cuts a character in two");
  assert.equal(parts.join(""), solid);
});

test("documents are off until the brain owner turns them on; off, nothing is added or found, and files stay", () =>
  withTx(appUrl, async (db) => {
    const docs = new Documents(db);
    assert.equal((await docs.settings()).on, false);
    await refuses(db, () => add(docs, "a.md", "backups run nightly"), Forbidden);
    await as(db, OTHER);
    await refuses(db, () => docs.turn(true), Forbidden, "only the brain owner has the switch");
    await as(db, FIRST);
    await docs.turn(true);
    await add(docs, "a.md", "backups run nightly");
    assert.deepEqual(await docs.settings(), { on: true, canChange: true, documents: 1, sections: 1, waiting: 1, limit: null, allowance: null });
    const [hit] = await docs.search({ query: "nightly backups" }, null);
    await docs.turn(false);
    assert.deepEqual(await docs.search({ query: "nightly backups" }, null), []);
    await refuses(db, () => docs.section(hit!.id), NotFound);
    assert.deepEqual(await paths(docs), ["a.md"]);
    assert.equal(await docs.deleteAll(), 1, "files can be deleted while it is off");
  }));

test("adding the same path replaces the file, unless nothing changed", () =>
  withDocuments(async (docs) => {
    assert.deepEqual(await add(docs, "a.md", "# One\nfirst\n# Two\nsecond"), [{ path: "a.md", result: "added", sections: 2 }]);
    const [before] = (await docs.list()).documents;
    assert.deepEqual(await add(docs, "a.md", "# One\nfirst\n# Two\nsecond"), [{ path: "a.md", result: "unchanged" }]);
    assert.deepEqual(await add(docs, "a.md", "# Three\nthird"), [{ path: "a.md", result: "replaced", sections: 1 }]);
    const [after] = (await docs.list()).documents;
    assert.equal(after!.id, before!.id);
    assert.deepEqual([after!.title, after!.sections], ["Three", 1]);
    assert.deepEqual(await docs.search({ query: "second" }, null), [], "the old text is gone from search");
    assert.deepEqual((await docs.export()).documents.map((d) => d.content), ["# Three\nthird"]);
  }));

test("a file holding a secret is refused by name and line, and the others go in", () =>
  withDocuments(async (docs) => {
    const results = await docs.add({ files: [file("good.md", "fine"), file("bad.md", `one\ntwo\nkey ${fake.awsKey()}`)] });
    assert.equal(results[0]!.result, "added");
    assert.equal(results[1]!.result, "refused");
    assert.match(results[1]!.reason!, /line 3.*aws_access_key/);
    assert.ok(!results[1]!.reason!.includes(fake.awsKey()));
    const key = await docs.add({ files: [file("key.md", `intro\n${fake.privateKey()}`)] });
    assert.match(key[0]!.reason!, /line 2/);
    assert.deepEqual(await paths(docs), ["good.md"]);
  }));

test("a file that isn't usable text at a plain path is refused, and the others go in", () =>
  withDocuments(async (docs) => {
    const bad = ["../up.md", "/root.md", "a//b.md", "a\\b.md", "a/./b.md", "photo.png", "line\nbreak.md", `${"x".repeat(300)}.md`];
    const results = await docs.add({ files: [...bad.map((p) => file(p, "x")), file("empty.md", " \n"), file("nul.md", "a\u0000b"), file("ok.markdown", "x")] });
    assert.deepEqual(results.map((r) => r.result), [...Array(bad.length + 2).fill("refused"), "added"]);
    await assert.rejects(docs.add({ files: [] }), InvalidMemory);
    await assert.rejects(docs.add({ files: [file("a.md", "x"), file("a.md", "y")] }), /a\.md.*twice/);
  }));

test("a shared space's documents are its members'; the adder, its manager and no one else change one", () =>
  withTx(ownerUrl, async (db) => {
    const carol = Number((await db.query(`insert into account (name, kind) values ('carol', 'person') returning id`)).rows[0].id);
    const dave = Number((await db.query(`insert into account (name, kind) values ('dave', 'person') returning id`)).rows[0].id);
    await db.query("set local role openbrain_app");
    const docs = new Documents(db);
    await docs.turn(true);
    await as(db, OTHER);
    await new Spaces(db).create({ name: "garden", label: "Garden", members: ["carol", "dave"] });
    await as(db, carol);
    await add(docs, "beds.md", "tomatoes in the south bed", "garden");
    await add(docs, "diary.md", "tomatoes are my secret");
    const [doc] = (await docs.list({ space: "garden" })).documents;
    assert.deepEqual([doc!.space, doc!.addedBy, doc!.canChange], ["garden", "carol", true]);

    await as(db, dave);
    assert.deepEqual(await paths(docs), ["beds.md"], "another member sees the space's, not carol's own");
    assert.deepEqual((await docs.search({ query: "tomatoes" }, null)).map((s) => s.path), ["beds.md"]);
    assert.equal((await docs.list()).documents[0]!.canChange, false);
    assert.equal((await add(docs, "beds.md", "changed", "garden"))[0]!.result, "refused");
    await refuses(db, () => docs.delete(doc!.id), Forbidden);
    assert.equal(await docs.deleteAll(), 0);
    assert.equal((await db.query("delete from document_section where document = $1 returning id", [doc!.id])).rows.length, 0, "nor by its sections");

    await as(db, FIRST);
    assert.deepEqual(await paths(docs), [], "not even the brain owner sees a space they aren't in");
    await refuses(db, () => docs.delete(doc!.id), NotFound);
    await refuses(db, () => add(docs, "x.md", "x", "garden"), InvalidMemory);

    await as(db, OTHER);
    assert.equal((await add(docs, "beds.md", "peppers now", "garden"))[0]!.result, "replaced", "the manager may");
    await new Spaces(db).removeMember("garden", "carol");
    await as(db, carol);
    assert.deepEqual(await paths(docs), ["diary.md"], "a removed member loses the space's at once, their own additions too");
    await as(db, OTHER);
    await docs.delete(doc!.id);
    assert.deepEqual(await paths(docs), []);
  }));

test("an archived space takes no documents, and a space holding some isn't deleted", () =>
  withDocuments(async (docs, db) => {
    const spaces = new Spaces(db);
    await spaces.create({ name: "garden", label: "Garden" });
    await add(docs, "beds.md", "tomatoes", "garden");
    await refuses(db, () => spaces.delete("garden"), /holds documents/);
    await spaces.archive("garden", true);
    await refuses(db, () => add(docs, "more.md", "x", "garden"), InvalidMemory);
    assert.equal(await docs.deleteAll({ space: "garden" }), 1, "what is there can still be removed");
    await spaces.delete("garden");
  }));

test("agents, apps, end users and the signed-out have no documents", () =>
  withDocuments(async (docs, db) => {
    await add(docs, "a.md", "backups", "household");
    await as(db, apps.first.id);
    const { rows: [eu] } = await db.query(`select account_id from create_end_user('doc-user')`);
    for (const id of [agent.id, apps.first.id, Number(eu.account_id), ""] as const) {
      await as(db, id);
      assert.deepEqual([await paths(docs), await docs.search({ query: "backups" }, null)], [[], []]);
      assert.equal((await docs.settings()).on, false);
      await refuses(db, () => add(docs, "b.md", "x"), Forbidden);
      await refuses(db, () => db.query("insert into document (owner, path, title, content, hash) values (coalesce(viewer(), 1), 'c.md', 'c', 'c', 'c')"), /row-level security/);
    }
  }));

test("the app can't move a document or a section to another space, or change who added it", () =>
  withDocuments(async (docs, db) => {
    await add(docs, "a.md", "x");
    for (const set of ["owner = 3", "author = 3", "path = 'b.md'"]) await refuses(db, () => db.query(`update document set ${set}`), /permission denied/);
    await refuses(db, () => db.query("update document_section set body = 'y'"), /permission denied/);
    await refuses(db, () => db.query("insert into document_section (document, owner, position, path, title, heading, body) select id, 3, 9, path, title, '', 'planted' from document"), /row-level security/);
    await refuses(db, () => db.query("update brain_setting set documents = false"), /permission denied/);
  }));

test("a section must be close in meaning; words then help rank what is left", () =>
  withDocuments(async (docs, db) => {
    await docs.add({ files: [file("near.md", "alpha text"), file("both.md", "restore the database backup"), file("far.md", "restore the database backup soon")] });
    await embedWith(db, (t) => at(t.includes("near.md") ? 0.8 : t.includes("both.md") ? 0.7 : 0.6));
    const found = await docs.search({ query: "restore database backup" }, QUESTION);
    assert.deepEqual(found.map((s) => s.path), ["both.md", "near.md"], "far.md has every word, but not the meaning");
    assert.deepEqual(await docs.search({ query: "short ribs" }, toVector([0, 0, 1, ...Array(765).fill(0)])), []);
  }));

test("without a vector to compare, a section needs more than half the question's words", () =>
  withDocuments(async (docs, db) => {
    await docs.add({ files: [file("a.md", "restore the database"), file("b.md", "a database of recipes")] });
    const query = "how do I restore the database backup now";
    assert.deepEqual((await docs.search({ query }, null)).map((s) => s.path), ["a.md"], "no question vector");
    assert.deepEqual((await docs.search({ query }, QUESTION)).map((s) => s.path), ["a.md"], "sections not embedded yet");
    await embedWith(db, () => at(0.1));
    assert.deepEqual(await docs.search({ query }, QUESTION), []);
    assert.deepEqual(await docs.search({ query: "what is the" }, null), [], "only stop words");
    await docs.add({ files: [file("c.md", "training for new staff")] });
    assert.deepEqual(await docs.search({ query: "how do I train for a marathon" }, null), [], "one word of two");
    assert.deepEqual((await docs.search({ query: "training" }, null)).map((s) => s.path), ["c.md"], "a question of one word");
  }));

test("words in a path or title find a section, and one space can be searched alone", () =>
  withDocuments(async (docs) => {
    await add(docs, "charts/ldap-auth/README.md", "# Sign-in\n## Adding people\nRun the script.");
    await add(docs, "ldap-auth.md", "shared notes", "household");
    assert.deepEqual((await docs.search({ query: "ldap auth" }, null)).map((s) => s.path).sort(), ["charts/ldap-auth/README.md", "ldap-auth.md"]);
    assert.deepEqual((await docs.search({ query: "ldap auth", space: "household" }, null)).map((s) => [s.path, s.space]), [["ldap-auth.md", "household"]]);
  }));

test("a search answers at most three sections, each a short passage, whatever the question holds", () =>
  withDocuments(async (docs) => {
    await docs.add({ files: [1, 2, 3, 4, 5].map((n) => file(`${n}.md`, `backup ${"x".repeat(1500)} ${"filler ".repeat(100)}`)) });
    const found = await docs.search({ query: "backup" }, null);
    assert.equal(found.length, 3);
    for (const s of found) assert.ok(s.passage.length > 0 && s.passage.length <= 320 && !s.passage.includes("\n"));
    const whole = await docs.section(found[0]!.id);
    assert.ok(whole.body.length > 2000);
    assert.equal(whole.path, found[0]!.path);
    for (const query of [`a\\b 'quoted' | & ! (x`, "C:\\temp\\backup's", "-- ; drop"]) await docs.search({ query }, null);
    await assert.rejects(docs.search({ query: " " }, null), InvalidMemory);
    await assert.rejects(docs.section("nope"), InvalidMemory);
  }));

test("sections are embedded one at a time with their path and headings, with no database held open meanwhile", () =>
  withDocuments(async (docs, db) => {
    await add(docs, "ops/a.md", "# Backups\nintro\n## Restoring\nstop the app");
    let scopes = 0;
    const scope: Scope = async (fn) => { scopes++; try { return await fn(db); } finally { scopes--; } };
    const texts: string[] = [];
    const embedder: Embedder = { model: "nomic-embed-text", embed: async (batch) => {
      assert.deepEqual([scopes, batch.length], [0, 1]);
      texts.push(batch[0]!);
      return [at(1)];
    } };
    assert.equal(await embedSections(scope, embedder), 2);
    assert.deepEqual(texts, ["ops/a.md Backups Backups\n\nintro", "ops/a.md Backups Restoring\n\nstop the app"]);
    assert.equal(await embedSections(scope, embedder), 0);
    assert.equal((await docs.settings()).waiting, 0);
    await add(docs, "ops/a.md", "new text");
    assert.equal((await docs.settings()).waiting, 1, "a replaced file is embedded again");
  }));

test("a section replaced while it was being embedded is skipped", () =>
  withDocuments(async (docs, db) => {
    await add(docs, "a.md", "old");
    let calls = 0;
    const embedder: Embedder = { model: "nomic-embed-text", embed: async () => {
      if (!calls++) await add(docs, "a.md", "new");
      return [at(1)];
    } };
    await embedSections((fn) => fn(db), embedder);
    assert.equal(calls, 2);
    assert.equal((await docs.settings()).waiting, 0);
  }));

test("a list is answered a page at a time", () =>
  withDocuments(async (docs) => {
    await docs.add({ files: ["a", "b", "c"].map((n) => file(`${n}.md`, n)) });
    const first = await docs.list({ limit: 2 });
    const second = await docs.list({ limit: 2, after: first.next! });
    assert.deepEqual([...first.documents, ...second.documents].map((d) => d.path), ["a.md", "b.md", "c.md"]);
    assert.equal(second.next, null);
    await assert.rejects(docs.list({ limit: 0 }), InvalidMemory);
  }));

test("a list can be narrowed to files whose path or title holds some text, or that say all of some words", () =>
  withDocuments(async (docs, db) => {
    await docs.add({ files: [file("ops/backups.md", "# Restoring a copy\nRun the newest dump."), file("ops/100%_done.md", "# Checklist\nBoiler service in May."), file("home/boiler.md", "# Heating\nBleed the radiators.")] });
    await add(docs, "shared/rota.md", "# Rota\nWho services the boiler.", "household");
    const found = async (q: string, more = {}) => (await docs.list({ q, ...more })).documents.map((d) => d.path);
    assert.deepEqual(await found("BACK"), ["ops/backups.md"], "part of a path, in any case");
    assert.deepEqual(await found("restoring a c"), ["ops/backups.md"], "part of a title");
    assert.deepEqual(await found("radiator"), ["home/boiler.md"], "a word in the file");
    assert.deepEqual(await found("boiler services"), ["ops/100%_done.md", "shared/rota.md"], "every word, in any form");
    assert.deepEqual(await found("boiler", { space: "household" }), ["shared/rota.md"]);
    assert.deepEqual(await found("0%_d"), ["ops/100%_done.md"], "a wildcard is only itself");
    assert.deepEqual(await found("the"), [], "a word too common to look up is no match");
    assert.equal((await found("  ")).length, 4, "nothing asked is the whole list");
    const first = await docs.list({ q: "boiler", limit: 2 });
    assert.deepEqual([first.documents.length, (await docs.list({ q: "boiler", limit: 2, after: first.next! })).documents.map((d) => d.path)], [2, ["shared/rota.md"]], "pages stay narrowed");
    await assert.rejects(docs.list({ q: "x".repeat(201) }), InvalidMemory);
    await as(db, OTHER);
    assert.deepEqual(await found("boiler"), ["shared/rota.md"], "someone else's own files stay theirs");
  }));

test("the routes: switch, add, list, search, read a section, export, delete", () =>
  withServer(async ({ base, db }) => {
    const call = async (method: string, path: string, body?: unknown, bearer = token, headers: Record<string, string> = {}) => {
      const res = await fetch(`${base}/api/documents${path}`, { method, headers: { authorization: `Bearer ${bearer}`, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };
    assert.equal((await fetch(`${base}/api/documents`)).status, 401);
    assert.equal((await call("PUT", "/settings", { on: true }, other.token)).status, 403);
    assert.equal((await call("PUT", "/settings", { on: "yes" })).status, 400);
    assert.equal((await call("POST", "", { files: [file("a.md", "x")] })).status, 403);
    assert.equal((await call("PUT", "/settings", { on: true })).body.on, true);
    assert.equal((await call("GET", "/settings", undefined, other.token)).body.canChange, false);
    const added = await call("POST", "", { space: "household", files: [file("ops/backups.md", "# Restoring\nRun restore.sh with the newest dump.")] });
    assert.deepEqual([added.status, added.body.files], [200, [{ path: "ops/backups.md", result: "added", sections: 1 }]]);
    const found = await call("GET", "/search?q=restore%20newest%20dump", undefined, other.token);
    assert.equal(found.body.sections[0].heading, "Restoring");
    assert.equal((await call("GET", `/sections/${found.body.sections[0].id}`)).body.body, "Run restore.sh with the newest dump.");
    assert.equal((await call("GET", "/search")).status, 400);
    assert.equal((await call("GET", "/export")).body.documents[0].content, "# Restoring\nRun restore.sh with the newest dump.");
    const { documents: [doc] } = (await call("GET", "")).body;
    assert.deepEqual([(await call("GET", "?q=backups")).body.documents.length, (await call("GET", "?q=nowhere")).body.documents.length], [1, 0]);
    assert.equal((await call("DELETE", `/${doc.id}`, undefined, other.token)).status, 403);
    assert.equal((await call("DELETE", `/${doc.id}`)).status, 204);
    assert.equal((await call("DELETE", `/${doc.id}`)).status, 404);
    assert.deepEqual((await call("DELETE", "")).body, { deleted: 0 });
    assert.equal((await call("PATCH", "")).status, 404);
    const { rows } = await db.query("select detail from event where detail::text like '%newest%'");
    assert.equal(rows.length, 0, "a document search leaves no record of the question");
  }));

test("a limit on sections refuses the file that would pass it, says why, and counts what a replaced file frees", () =>
  withTx(appUrl, async (db) => {
    const docs = new Documents(db, undefined, 3);
    assert.equal((await docs.turn(true)).limit, 3);
    const parts = (n: number) => Array.from({ length: n }, (_, i) => `# Part ${i}\ntext ${i}`).join("\n");
    const added = await docs.add({ files: [file("a.md", parts(2)), file("b.md", parts(2)), file("c.md", parts(1))] });
    assert.deepEqual(added.map((r) => r.result), ["added", "refused", "added"]);
    assert.match(added[1]!.reason!, /^over the limit: this brain holds up to 3 sections of documents and has 2; this file needs 2/);
    assert.equal((await add(docs, "a.md", parts(3)))[0]!.result, "refused");
    assert.deepEqual((await docs.export()).documents.map((d) => d.content), [parts(2), parts(1)], "a refused replacement leaves the file as it was");
    await docs.delete((await docs.list()).documents[1]!.id);
    assert.equal((await add(docs, "a.md", parts(3)))[0]!.result, "replaced");
    // What others keep in the brain counts too, whether or not the caller sees it.
    await as(db, OTHER);
    assert.equal((await add(docs, "theirs.md", "x"))[0]!.result, "refused");
    assert.equal((await docs.settings()).sections, 3);
  }));

test("with a limit of none, documents can't be turned on; ones already there aren't searched, and can be exported and deleted", () =>
  withDocuments(async (on, db) => {
    await add(on, "ops/backups.md", "Run the restore script.");
    const closed = new Documents(db, undefined, 0);
    await refuses(db, () => closed.turn(true), Forbidden);
    const settings = await closed.settings();
    assert.deepEqual([settings.on, settings.limit, settings.documents], [false, 0, 1]);
    assert.deepEqual(await closed.search({ query: "restore script" }, null), []);
    const { rows: [s] } = await db.query("select id from document_section");
    await refuses(db, () => closed.section(s.id), NotFound);
    await refuses(db, () => add(closed, "b.md", "x"), Forbidden);
    assert.equal((await closed.export()).documents.length, 1);
    assert.equal((await closed.turn(false)).on, false);
    assert.equal(await closed.deleteAll(), 1);
  }));

test("the limit is read from the environment, and anything but a whole number or unlimited stops the start", () => {
  assert.equal(sectionLimitFromEnv({ DOCUMENT_SECTION_LIMIT: "unlimited" }), null);
  assert.equal(sectionLimitFromEnv({}), null);
  assert.equal(sectionLimitFromEnv({ DOCUMENT_SECTION_LIMIT: "" }), null);
  assert.equal(sectionLimitFromEnv({ DOCUMENT_SECTION_LIMIT: "0" }), 0);
  assert.equal(sectionLimitFromEnv({ DOCUMENT_SECTION_LIMIT: "2000" }), 2000);
  for (const bad of ["-1", "2k", "1.5", "none", "Unlimited"]) assert.throws(() => sectionLimitFromEnv({ DOCUMENT_SECTION_LIMIT: bad }), /DOCUMENT_SECTION_LIMIT/);
});

test("a brain over its limit, as after a move to a smaller plan, still takes a smaller version of a file", () =>
  withDocuments(async (docs, db) => {
    await docs.add({ files: [file("a.md", "# 1\nx\n# 2\nx\n# 3\nx"), file("b.md", "x")] });
    const smaller = new Documents(db, undefined, 2);
    assert.equal((await add(smaller, "c.md", "x"))[0]!.result, "refused");
    assert.equal((await add(smaller, "a.md", "# 1\nx\n# 2\nx"))[0]!.result, "replaced");
    assert.equal((await add(smaller, "a.md", "# 1\nx\n# 2\nx\n# 3\ny"))[0]!.result, "refused");
  }));

// ---- The monthly allowance ----

// As withDocuments, with an allowance. nextMonth makes what was used so far last month's, which only the database's owner can.
const withAllowance = (allowance: number, fn: (b: { docs: Documents; db: pg.Client; nextMonth: () => Promise<unknown> }) => Promise<void>) =>
  withTx(ownerUrl, async (db) => {
    await db.query("set local role openbrain_app");
    const docs = new Documents(db, undefined, null, allowance);
    await docs.turn(true);
    await fn({ docs, db, nextMonth: () => db.query("reset role; update document_work set month = month - interval '1 month'; set local role openbrain_app") });
  });
const embedder = (model = "nomic-embed-text"): Embedder => ({ model, embed: async (texts) => texts.map(() => at(1)) });
const sections = (n: number, word = "words") => Array.from({ length: n }, (_, i) => `# ${i}\n${word} ${i}`).join("\n");
const firstOfNextMonth = () => { const now = new Date(); return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10); };

test("without an allowance nothing is counted, and the settings have none", () =>
  withDocuments(async (docs, db) => {
    await add(docs, "a.md", sections(3));
    assert.equal(await embedSections((fn) => fn(db), embedder()), 3);
    assert.equal((await docs.settings()).allowance, null);
    assert.equal((await db.query("select document_work_used()::int as n")).rows[0].n, 0);
  }));

test("indexing stops at the month's allowance: files still go in and are found by their words, and the rest are indexed next month", () =>
  withAllowance(3, async ({ docs, db, nextMonth }) => {
    const index = () => embedSections((fn) => fn(db), embedder(), 3);
    await add(docs, "a.md", sections(5, "kettle"));
    assert.equal(await index(), 3);
    assert.deepEqual((await docs.settings()).allowance, { used: 3, limit: 3, resets: firstOfNextMonth() });
    assert.equal((await docs.settings()).waiting, 2);
    assert.equal(await index(), 0);
    assert.equal((await add(docs, "b.md", "# Descaling\nUse vinegar."))[0]!.result, "added");
    assert.equal((await docs.search({ query: "descaling vinegar" }, null))[0]!.path, "b.md");
    await nextMonth();
    assert.equal((await docs.settings()).allowance!.used, 0);
    assert.equal(await index(), 3);
    assert.equal((await docs.settings()).waiting, 0);
  }));

test("deleting and adding again takes more of the allowance, and a section whose indexing fails takes none", () =>
  withAllowance(10, async ({ docs, db }) => {
    const index = (by = embedder()) => embedSections((fn) => fn(db), by, 10);
    await add(docs, "a.md", sections(2));
    await assert.rejects(index({ ...embedder(), embed: async () => { throw new Error("down"); } }), /down/);
    assert.equal((await docs.settings()).allowance!.used, 0);
    await index();
    await docs.deleteAll();
    await add(docs, "a.md", sections(2));
    await index();
    assert.equal((await docs.settings()).allowance!.used, 4);
    await add(docs, "a.md", sections(2));
    assert.equal(await index(), 0, "the same file again is no work");
  }));

test("a change of model indexes every section again without taking from the allowance, even when it is used up", () =>
  withAllowance(2, async ({ docs, db }) => {
    await add(docs, "a.md", sections(3));
    assert.equal(await embedSections((fn) => fn(db), embedder(), 2), 2);
    assert.equal(await embedSections((fn) => fn(db), embedder("another-model"), 2), 2, "the third has never been indexed, so it waits");
    assert.equal((await docs.settings()).allowance!.used, 2);
  }));

test("what the model beside a brain is started for is only what can be indexed now", () =>
  withAllowance(2, async ({ docs, db, nextMonth }) => {
    const due = async (model = "nomic-embed-text", allowance: number | null = 2) => {
      await db.query("reset role");
      const { rows: [r] } = await db.query("select document_sections_due($1, $2)::int as n", [model, allowance]);
      await db.query("set local role openbrain_app");
      return r.n;
    };
    await add(docs, "a.md", sections(3));
    assert.equal(await due(), 3);
    await embedSections((fn) => fn(db), embedder(), 2);
    assert.equal(await due(), 0);
    assert.equal(await due(undefined, null), 1, "with no allowance");
    assert.equal(await due("another-model"), 2);
    await nextMonth();
    assert.equal(await due(), 1);
    await docs.turn(false);
    assert.equal(await due(), 0);
  }));

test("indexing goes on by itself in the new month", () =>
  withAllowance(1, async ({ docs, db, nextMonth }) => {
    let last: Promise<unknown> = Promise.resolve();
    const inTurn = <T>(fn: () => Promise<T>): Promise<T> => { const next = last.then(fn); last = next.catch(() => {}); return next; };
    await add(docs, "a.md", sections(2));
    const waiting = async () => (await inTurn(() => docs.settings())).waiting;
    const until = async (n: number) => { for (let i = 0; i < 200 && (await waiting()) !== n; i++) await new Promise((r) => setTimeout(r, 10)); assert.equal(await waiting(), n); };
    const stop = embedWhenNew({ subscribe: () => () => {} }, async () => { await embedSections((fn) => inTurn(() => fn(db)), embedder(), 1); }, { sweepMs: 20 });
    await until(1);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await waiting(), 1);
    await inTurn(nextMonth);
    await until(0);
    stop();
    await last;
  }));

test("only the database's owner changes what was counted, and the app can't see how many sections are due", () =>
  withDocuments(async (_docs, db) => {
    for (const query of ["select * from document_work", "delete from document_work", "select document_sections_due('m', 1)"]) await refuses(db, () => db.query(query), /permission denied/, query);
  }));

test("the allowance is read from the environment, and anything but a whole number or unlimited stops the start", () => {
  const from = (set?: string) => documentAllowanceFromEnv({ DOCUMENT_MONTHLY_ALLOWANCE: set });
  assert.deepEqual([undefined, "", "unlimited", "0", "11000"].map(from), [null, null, null, 0, 11000]);
  for (const bad of ["-1", "11k", "1.5", "none"]) assert.throws(() => from(bad), /DOCUMENT_MONTHLY_ALLOWANCE/);
});
