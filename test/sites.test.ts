import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type pg from "pg";
import { Documents } from "../src/documents.ts";
import { readHtml } from "../src/html.ts";
import { Conflict, Forbidden, InvalidMemory, NotFound } from "../src/memory.ts";
import { isPublicAddress, MAX_PAGE_BYTES, parseRobots, SiteFetch, siteHostsFromEnv, SiteRefused, USER_AGENT, type SiteFetchOptions } from "../src/site-fetch.ts";
import { MAX_PAGES, pathOf, SiteReadings, Sites } from "../src/sites.ts";
import { fake, appUrl, firstName, other, token, withServer, withTx } from "./helpers.ts";

// Linked documentation sites. The site here is a real HTTPS server on this machine, which is a private address: the
// tests name it in hosts, as DOCUMENT_SITE_HOSTS does, and nothing else private is ever reached.
type Answer = { status?: number; type?: string; body?: string | Buffer; headers?: Record<string, string>; afterMs?: number };
let server: Server, port = 0, ca = "", dir = "", hits: IncomingMessage[] = [], site: Record<string, Answer> = {};
const HTML = "text/html; charset=utf-8", page = (title: string, body: string) => ({ type: HTML, body: `<title>${title}</title><nav>Menu words</nav><main><h1>${title}</h1><p>${body}</p></main>` });
const asked = () => hits.map((h) => h.url);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "openbrain-sites-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=docs.test", "-addext", "subjectAltName=DNS:docs.test,DNS:inner.test",
    "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  ca = readFileSync(join(dir, "cert.pem"), "utf8");
  server = createServer({ key: readFileSync(join(dir, "key.pem")), cert: ca }, (req: IncomingMessage, res: ServerResponse) => {
    hits.push(req);
    const { status = 200, type = "text/plain", body = "", headers = {}, afterMs = 0 } = site[req.url!] ?? { status: 404, type: HTML, body: "<p>Not found</p>" };
    setTimeout(() => res.writeHead(status, { "content-type": type, ...headers }).end(body), afterMs);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true });
});
beforeEach(() => { hits = []; site = {}; });

const here = async () => [{ address: "127.0.0.1", family: 4 }];
const options = (): SiteFetchOptions => ({ hosts: [`docs.test:${port}`], lookup: here, ca, paceMs: 0 });
const at = (path: string) => `https://docs.test:${port}${path}`;
const get = (url: string, opts: SiteFetchOptions = options()) => new SiteFetch(opts).get(new URL(url));

test("only addresses that anyone on the internet reaches are public", () => {
  for (const ip of ["1.1.1.1", "93.184.216.34", "2606:4700::1111", "2a09:8280:1::1"]) assert.ok(isPublicAddress(ip), ip);
  for (const ip of ["0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.0.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "::ffff:10.0.0.1", "::ffff:1.1.1.1", "64:ff9b::a00:1", "fe80::1", "fc00::1", "fd00::1", "fdaa:0:1::3", "ff02::1", "2002:a00:1::", "2001:0:1::", "2001:db8::1", "docs.test", ""]) assert.ok(!isPublicAddress(ip), ip);
});

test("a private address is refused however it is written, and so are other schemes, ports and sign-ins", async () => {
  for (const url of ["https://127.0.0.1/", "https://127.1/", "https://0x7f000001/", "https://2130706433/", "https://[::1]/", "https://[::ffff:10.0.0.1]/", "https://169.254.169.254/latest/meta-data", "https://10.0.0.1/", "https://[fdaa::3]/"]) {
    await assert.rejects(get(url), { name: "Error", message: "only public websites can be linked" }, url);
  }
  await assert.rejects(get("http://docs.example/"), /https/);
  await assert.rejects(get("https://docs.example:8443/"), /usual port/);
  await assert.rejects(get("https://me:pw@docs.example/"), /user name/);
  assert.deepEqual(hits, []);
});

test("a name is refused when any of its addresses is private, and the connection asks for no second answer", async () => {
  const lookups: string[] = [];
  const answer = (...addresses: string[]) => async (host: string) => { lookups.push(host); return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })); };
  for (const found of [["127.0.0.1"], ["1.1.1.1", "10.0.0.1"], ["fdaa::3"]]) {
    await assert.rejects(get("https://inner.test/", { lookup: answer(...found), ca, paceMs: 0 }), /only public websites/, found.join());
  }
  assert.deepEqual(hits, []);
  // What is checked is what is connected to: one lookup for each request (robots.txt, then the page), none after it.
  lookups.length = 0;
  site["/"] = page("Home", "Hello.");
  await get(at("/"), { ...options(), lookup: answer("127.0.0.1") });
  assert.deepEqual(lookups, ["docs.test", "docs.test"]);
});

test("a redirect is held to the same rules as the address it came from", async () => {
  for (const [path, location] of [["/a", "https://127.0.0.1/x"], ["/b", "https://inner.test/x"], ["/c", "http://docs.test/x"], ["/d", `https://docs.test:${port + 1}/x`]] as const) {
    site[path] = { status: 302, headers: { location } };
    await assert.rejects(get(at(path)), SiteRefused, location);
  }
  assert.ok(!asked().includes("/x"));
  site["/loop"] = { status: 302, headers: { location: "/loop" } };
  await assert.rejects(get(at("/loop")), /too many times/);
  site["/old"] = { status: 301, headers: { location: "/new" } };
  site["/new"] = page("New", "Moved here.");
  assert.equal((await get(at("/old"))).url.pathname, "/new");
});

test("DOCUMENT_SITE_HOSTS names the private hosts an operator lets people link; unset, there are none", () => {
  assert.deepEqual(siteHostsFromEnv({}), []);
  assert.deepEqual(siteHostsFromEnv({ DOCUMENT_SITE_HOSTS: "" }), []);
  assert.deepEqual(siteHostsFromEnv({ DOCUMENT_SITE_HOSTS: " Wiki.lan, docs.lan:8443 ," }), ["wiki.lan", "docs.lan:8443"]);
});

test("a page is unzipped, cut off when it is too large either way, and an untrusted certificate is refused", async () => {
  site["/zip"] = { type: HTML, body: gzipSync("<p>Hello zipped</p>"), headers: { "content-encoding": "gzip" } };
  assert.match((await get(at("/zip"))).text, /Hello zipped/);
  site["/bomb"] = { body: gzipSync(Buffer.alloc(MAX_PAGE_BYTES + 1)), headers: { "content-encoding": "gzip" } };
  await assert.rejects(get(at("/bomb")), /larger than 5 MB/);
  site["/big"] = { body: Buffer.alloc(MAX_PAGE_BYTES + 1) };
  await assert.rejects(get(at("/big")), /larger than 5 MB/);
  await assert.rejects(get(at("/zip"), { ...options(), ca: undefined }), /certificate/);
  assert.ok(hits.every((h) => h.headers["user-agent"] === USER_AGENT));
});

test("robots.txt: our own group or everyone's, the longest rule, wildcards, delays and sitemaps", () => {
  const own = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: other\nUser-agent: openbrain-docs\nDisallow: /private # why\nAllow: /private/open\nCrawl-delay: 2\nSitemap: https://a.example/map.xml");
  assert.deepEqual(["/", "/private/x", "/private/open/x"].map(own.allows), [true, false, true]);
  assert.deepEqual([own.delayMs, own.sitemaps], [2000, ["https://a.example/map.xml"]]);
  const all = parseRobots("User-agent: *\nDisallow: /*.php$\nDisallow: /a*/b\nDisallow:");
  assert.deepEqual(["/x.php", "/x.php5", "/aaa/b/c", "/a", "/"].map(all.allows), [false, true, false, true, true]);
  assert.ok(parseRobots("<html>not a robots file</html>").allows("/"));
  assert.throws(() => parseRobots("User-agent: *\nCrawl-delay: 3600"), SiteRefused);
  const slow = Date.now();
  parseRobots(`User-agent: *\nDisallow: /${"*a".repeat(5000)}$`).allows(`/${"a".repeat(20_000)}b`);
  assert.ok(Date.now() - slow < 1000, "a rule can't be written to take for ever");
});

test("a page robots.txt closes isn't asked for, and a site whose robots.txt fails isn't read", async () => {
  site["/robots.txt"] = { body: "User-agent: *\nDisallow: /closed" };
  site["/closed"] = page("Closed", "x");
  await assert.rejects(get(at("/closed")), /robots\.txt asks/);
  assert.deepEqual(asked(), ["/robots.txt"]);
  site["/robots.txt"] = { status: 503 };
  await assert.rejects(get(at("/")), /robots\.txt can't be read/);
});

test("requests to a site are paced", async () => {
  site["/"] = page("Home", "x");
  const web = new SiteFetch({ ...options(), paceMs: 80 }), started = Date.now();
  await web.get(new URL(at("/")));
  await web.get(new URL(at("/")));
  assert.ok(Date.now() - started >= 155);
});

test("a web page becomes Markdown: its main text, without menus, scripts or what is hidden", () => {
  const { markdown, links } = readHtml(`<html><head><title>Guide &amp; more</title><style>x{}</style></head><body><nav><a href="/next">Next</a></nav>
    <main><h1>Install<a href="#install">#</a></h1><p>Run   the <b>installer</b>,<br>then <code>app start</code>.</p>
    <ul><li><p>First</p></li><li>Second</li></ul><pre><code># not a heading
  indented
</code></pre><table><tr><th>Port</th><th>Use</th></tr><tr><td>80</td><td>web</td></tr></table><script>evil()</script><div hidden>Secret</div></main><footer>Foot</footer></body></html>`);
  assert.equal(markdown, "# Install\n\nRun the installer,\nthen `app start`.\n\n- First\n- Second\n\n```\n# not a heading\n  indented\n```\n\nPort | Use\n80 | web");
  assert.deepEqual(links, ["/next", "#install"]);
  assert.equal(readHtml("<title>Only a title</title><body><p>Text.</p>").markdown, "# Only a title\n\nText.");
  assert.equal(readHtml("<title>Empty</title>").markdown, "");
  assert.ok(readHtml("<div>".repeat(100_000) + "deep").markdown.endsWith("deep"), "however deep its tags go");
});

test("a heading is its own words, without the link to itself that a documentation generator puts in or beside it", () => {
  const headings = (html: string) => readHtml(`<main>${html}</main>`).markdown;
  // As Starlight, Docusaurus, VitePress and MkDocs write them, then a heading that is all one link.
  assert.equal(headings(`<div class="sl-heading-wrapper level-h2"><h2 id="a">Get a key</h2><a class="sl-anchor-link" href="#a"><span aria-hidden="true" class="sl-anchor-icon"><svg></svg></span><span class="sr-only">Section titled “Get a key”</span></a></div><p>Text.</p>`), "## Get a key\n\nText.");
  assert.equal(headings(`<h2 class="anchor" id="b">Specifying title<a href="#b" class="hash-link" aria-label="Direct link">\u200b</a></h2><p>Text.</p>`), "## Specifying title\n\nText.");
  assert.equal(headings(`<h2 id="c">Links <a class="header-anchor" href="#c">Permalink</a></h2><p>Text.</p>`), "## Links\n\nText.");
  assert.equal(headings(`<h2 id="d"><a class="toclink" href="#d">Inline metadata</a></h2><p>Text.</p>`), "## Inline metadata\n\nText.");
  assert.equal(headings(`<h2 id="e"><a class="anchor" href="#e">All one link</a></h2><p>See <a href="#d">above</a>.</p>`), "## All one link\n\nSee above.");
});

test("a header inside the page's main text is part of it, and the site's own header isn't", () => {
  assert.equal(readHtml("<body><header><h1>Acme</h1></header><main><article><header><h1>Admonitions</h1></header><p>Text.</p></article></main></body>").markdown, "# Admonitions\n\nText.");
  assert.equal(readHtml("<body><header><h1>Acme</h1></header><h2>Setup</h2><p>Text.</p></body>").markdown, "## Setup\n\nText.");
});

test("an article with the page's title is the page, without what stands beside it", () => {
  const beside = "<div class=toc><ul><li>Usage</li></ul></div>";
  assert.equal(readHtml(`<main><article><h1>Tabs</h1><p>Text.</p></article>${beside}</main>`).markdown, "# Tabs\n\nText.");
  assert.equal(readHtml("<main><h1>News</h1><article><p>One.</p></article></main>").markdown, "# News\n\nOne.");
  assert.equal(readHtml("<main><article><h1>A</h1><p>One.</p></article><article><h1>B</h1><p>Two.</p></article></main>").markdown, "# A\n\nOne.\n\n# B\n\nTwo.");
});

test("a heading keeps a # of its own", () => {
  assert.equal(readHtml(`<main><h2>New in C# <a href="#new">#</a></h2><p>Text.</p></main>`).markdown, "## New in C#\n\nText.");
  assert.equal(readHtml(`<main><h2>F#</h2><p>Text.</p></main>`).markdown, "## F#\n\nText.");
});

// Nothing else is answered while a page is taken apart, so its cost has to grow with its length and no faster.
test("a page written to be slow to read is read quickly", () => {
  const long = 2_000_000, times = (text: string) => text.repeat(long / text.length);
  for (const html of [`<h2>${times("#")}x</h2>`, `<h2>a${times("&nbsp;")}x</h2>`, times("<p>a</p>"), times("<i>a</i> "), `<ul>${times("<li>a</li>")}</ul>`,
    `<pre>a${times(" ")}x</pre>`, `<pre>a${times(" |")}x</pre>`, times("<a href=#>") + "x", `<h2>${times("<a href=#>")}x</h2>`]) {
    const start = performance.now();
    readHtml(`<main>${html}</main>`);
    assert.ok(performance.now() - start < 5000, `${html.slice(0, 20)} took ${Math.round(performance.now() - start)} ms`);
  }
  const start = performance.now();
  parseRobots(`User-agent: *\nDisallow: /a${times(" ")}b`);
  assert.ok(performance.now() - start < 5000);
});

test("one page has one path, whichever way its address is written", () => {
  for (const path of ["/guide", "/guide/", "/guide.html", "/guide.md", "/guide/index.html", "//guide"]) assert.equal(pathOf(new URL(`https://a.example${path}`)), "a.example/guide.md", path);
  assert.equal(pathOf(new URL("https://a.example/")), "a.example.md");
  assert.equal(pathOf(new URL("https://a.example/v1.2/%C3%A9t%C3%A9")), "a.example/v1.2/été.md");
  assert.equal(pathOf(new URL("https://a.example/a%00b%5Cc")), "a.example/a%00b%5Cc.md");
  assert.ok(pathOf(new URL(`https://a.example/${"a".repeat(1000)}`)).length <= 300);
});

// ---- Sites in the brain ----

const as = (db: pg.Client, id: number) => db.query("select set_config('openbrain.viewer', $1, true)", [String(id)]);
type Brain = { db: pg.Client; docs: Documents; sites: Sites; link: (url: string, space?: string) => Promise<string>; read: (id: string) => Promise<void>; paths: () => Promise<string[]> };

// A brain with documents on, as its owner. link and read wait until the site has been read.
const withSites = (fn: (b: Brain) => Promise<void>, limit: number | null = null, allowance: number | null = null) => withTx(appUrl, async (db) => {
  const docs = new Documents(db, undefined, limit, allowance), sites = new Sites(db, docs);
  await docs.turn(true);
  const readings = new SiteReadings({ documentsOf: (d) => new Documents(d, undefined, limit, allowance), fetch: options() });
  const run = (reading: Awaited<ReturnType<Sites["add"]>>) => readings.start((f) => f(db), reading);
  await fn({
    db, docs, sites,
    link: async (url, space) => { const made = await sites.add({ url, space, rightToCopy: true }); await run(made); return made.id; },
    read: async (id) => run(await sites.refresh(id)),
    paths: async () => (await db.query("select path from document where site is not null")).rows.map((r) => r.path.replace(`docs.test_${port}`, "")).sort(),
  });
});

test("the pages llms.txt lists are read, those on the site and under the address given, and found with their address", () => withSites(async ({ docs, sites, link, paths }) => {
  site["/guide/"] = page("Guide", "Welcome to the guide.");
  site["/guide/llms.txt"] = { body: `# Docs\n- [Backups](/guide/backups.md): how\n- [Same](backups.html)\n- [Outside](/blog/post)\n- [Elsewhere](https://elsewhere.example/guide/x)\n- [Query](/guide/x?y=1)\n- [Picture](/guide/a.png)` };
  site["/guide/backups.md"] = { type: "text/markdown", body: "# Restoring\nRun restore.sh with the newest dump." };
  const id = await link(at("/guide/"));
  const [linked] = await sites.list();
  assert.deepEqual([linked!.id, linked!.status, linked!.reason, linked!.found, linked!.read, linked!.pages], [id, "done", null, 2, 2, 2]);
  assert.deepEqual(await paths(), ["/guide.md", "/guide/backups.md"]);
  const [found] = await docs.search({ query: "restore newest dump" }, null);
  assert.deepEqual([found!.url, found!.heading], [at("/guide/backups.md"), "Restoring"]);
  assert.equal((await docs.section(found!.id)).url, at("/guide/backups.md"));
  await docs.add({ files: [{ path: "backups/own.md", content: "# Ours\nRestore the newest dump." }] });
  for (const q of [undefined, "backups", "newest dump"]) assert.deepEqual((await docs.list({ q })).documents.map((d) => d.path), ["backups/own.md"], "a linked page isn't a file");
  assert.ok(!(await docs.search({ query: "menu words" }, null)).length, "menus aren't kept");
  assert.ok(!asked().some((u) => /blog|\?|png/.test(u!)));
}));

test("without llms.txt its sitemaps are read, and without those the links of the first page", () => withSites(async ({ link, paths }) => {
  site["/"] = page("Home", "Hi.");
  site["/llms.txt"] = page("Home", "A site that answers every address with its home page.");
  site["/robots.txt"] = { body: `Sitemap: ${at("/maps.xml")}` };
  site["/maps.xml"] = { type: "application/xml", body: `<sitemapindex><sitemap><loc>${at("/one.xml")}</loc></sitemap><sitemap><loc>https://127.0.0.1/two.xml</loc></sitemap></sitemapindex>` };
  site["/one.xml"] = { type: "application/xml", body: `<urlset><url><loc>${at("/a")}</loc></url><url><loc> ${at("/v1.2/b")} </loc></url></urlset>` };
  site["/a"] = page("A", "Alpha."); site["/v1.2/b"] = page("B", "Beta.");
  await link(at("/"));
  assert.deepEqual(await paths(), [".md", "/a.md", "/v1.2/b.md"]);
  site = { "/docs": { type: HTML, body: `<nav><a href="/docs/one">1</a><a href="/other">x</a><a href="mailto:a@b.example">m</a></nav><main>Start.</main>` }, "/docs/one": page("One", "Uno.") };
  await link(at("/docs"));
  assert.deepEqual((await paths()).filter((p) => p.startsWith("/docs")), ["/docs.md", "/docs/one.md"]);
}));

test("the bundles of a whole site that an llms.txt lists aren't pages: its sitemap is read then, and its links after that", () => withSites(async ({ link, paths }) => {
  site["/docs/"] = { type: HTML, body: `<main><h1>Docs</h1><a href="/docs/linked">x</a></main>` };
  site["/docs/llms.txt"] = { body: `[Small](${at("/docs/llms-small.txt")}) [Full](/docs/llms-full.txt) [Set](/docs/_llms-txt/guides.txt) [Index](/docs/llms.txt)` };
  for (const p of ["/docs/llms-small.txt", "/docs/llms-full.txt", "/docs/_llms-txt/guides.txt"]) site[p] = { body: "# Everything\nThe whole site at once." };
  site["/sitemap.xml"] = { type: "text/xml", body: `<urlset><url><loc>${at("/docs/")}</loc></url><url><loc>${at("/docs/errors")}</loc></url></urlset>` };
  site["/docs/errors"] = page("Errors", "What each means."); site["/docs/linked"] = page("Linked", "By a link.");
  await link(at("/docs"));
  assert.deepEqual(await paths(), ["/docs.md", "/docs/errors.md"]);
  assert.ok(!asked().some((u) => /llms-/.test(u!)));
  delete site["/sitemap.xml"];
  await link(at("/docs/"));
  assert.ok(asked().includes("/docs/linked"));
}));

test("the sitemap adds the pages llms.txt leaves out, and gives the address of the page whose Markdown it lists", () => withSites(async ({ db, docs, link, paths }) => {
  site["/ruff/"] = page("Ruff", "A linter.");
  site["/ruff/llms.txt"] = { body: "[Settings](/ruff/settings/index.md) [FAQ](/ruff/faq.md)" };
  site["/ruff/settings/index.md"] = { type: "text/markdown", body: "# Settings\nSet the line length." };
  site["/ruff/faq.md"] = { type: "text/markdown", body: "# FAQ\nIs it fast?" };
  // Beside its pages, not at the site's root, with each page's translations named, and listed as pages of their own.
  site["/ruff/sitemap.xml"] = { type: "application/xml", body: `<urlset xmlns:xhtml="x"><url><loc>${at("/ruff/settings/")}</loc><xhtml:link rel="alternate" hreflang="en" href="${at("/ruff/settings/")}"/>
    <xhtml:link rel="alternate" hreflang="es" href="${at("/ruff/es/settings/")}"/></url><url><loc>${at("/ruff/es/settings/")}</loc><xhtml:link rel="alternate" hreflang="en" href="${at("/ruff/settings/")}"/>
    <xhtml:link rel="alternate" hreflang="es" href="${at("/ruff/es/settings/")}"/></url><url><loc>${at("/ruff/rules/f401/")}</loc></url></urlset>` };
  site["/ruff/rules/f401/"] = page("F401", "Unused import.");
  await link(at("/ruff/"));
  assert.deepEqual(await paths(), ["/ruff.md", "/ruff/faq.md", "/ruff/rules/f401.md", "/ruff/settings.md"]);
  assert.equal((await docs.search({ query: "line length" }, null))[0]!.url, at("/ruff/settings/"));
  assert.deepEqual((await db.query("select count(*)::int as n from document where url like '%.md'")).rows, [{ n: 1 }], "the FAQ's page address isn't known");
  assert.ok(asked().includes("/ruff/settings/index.md") && !asked().includes("/ruff/settings/"), "the Markdown is what is read");
  // From a part of the site, its lists are found in the folders above.
  site["/ruff/rules/"] = page("Rules", "All of them.");
  hits = [];
  await link(at("/ruff/rules/"));
  assert.ok((await paths()).includes("/ruff/rules.md"));
  assert.ok(asked().includes("/ruff/rules/f401/"));
}));

test("a Markdown page's headings are their words, without a link to themselves or an escaped space", () => withSites(async ({ db, link }) => {
  site["/docs/llms.txt"] = { body: "[A](/docs/a.md)" };
  site["/docs/a.md"] = { type: "text/markdown", body: "# MPA Mode&#x20;\nOne.\n\n## [Fix `safety`](#fix-safety)\nTwo.\n\n## Code files {#code-files}\nFiles.\n\n## See [the guide](/guide)\nThree, [above](#fix-safety)." };
  await link(at("/docs/"));
  assert.deepEqual((await db.query("select heading, body from document_section order by id")).rows, [
    { heading: "MPA Mode", body: "One." }, { heading: "Fix `safety`", body: "Two." }, { heading: "Code files", body: "Files." }, { heading: "See [the guide](/guide)", body: "Three, [above](#fix-safety)." }]);
}));

test("an address that is only the folder of its pages is read from the site's lists", () => withSites(async ({ sites, link, paths }) => {
  site["/llms.txt"] = { body: "[One](/guide/one.md) [Other](/reference/two.md)" };
  site["/guide/one.md"] = { type: "text/markdown", body: "# One\nUno." };
  await link(at("/guide/"));
  assert.deepEqual(await paths(), ["/guide/one.md"]);
  await link(at("/nothing/"));
  assert.equal((await sites.list())[1]!.reason, "the site answered 404 at that address");
}));

test("a refresh takes in what changed, drops pages that are gone, and keeps one that only failed", () => withSites(async ({ db, sites, link, read, paths }) => {
  site["/"] = page("Home", "Hi.");
  site["/llms.txt"] = { body: "[a](/a) [b](/b) [c](/c) [d](/d)" };
  for (const p of ["a", "b", "c", "d"]) site[`/${p}`] = page(p, `Old ${p}.`);
  const id = await link(at("/"));
  const ids = async () => Object.fromEntries((await db.query("select path, id from document")).rows.map((r) => [r.path.at(-4), r.id]));
  const old = await ids();
  site["/a"] = page("a", "New words."); site["/b"] = { status: 410 }; site["/c"] = { status: 500 };
  site["/llms.txt"] = { body: "[a](/a) [b](/b) [c](/c)" };
  await read(id);
  assert.deepEqual(await paths(), [".md", "/a.md", "/c.md"]);
  assert.equal((await ids()).a, old.a, "a page keeps its id");
  assert.equal((await db.query("select content from document where path like '%/a.md'")).rows[0].content, "# a\n\nNew words.");
  const [linked] = await sites.list();
  assert.deepEqual([linked!.status, linked!.reason], ["done", "2 pages couldn't be read (the first: the site answered 410)"]);
  site = { "/robots.txt": { body: "User-agent: *\nDisallow: /" } };
  await read(id);
  assert.deepEqual([(await sites.list())[0]!.status, (await sites.list())[0]!.reason, (await paths()).length], ["failed", "the site's robots.txt asks for this page not to be read", 3]);
}));

test("a reading stops at the brain's limit, at the most pages, and when the site keeps failing", async () => {
  await withSites(async ({ docs, sites, link }) => {
    site["/"] = page("Home", "Hi."); site["/llms.txt"] = { body: "[a](/a) [b](/b)" }; site["/a"] = page("a", "Alpha."); site["/b"] = page("b", "Beta.");
    await link(at("/"));
    const [linked] = await sites.list();
    assert.equal(linked!.status, "done");
    assert.match(linked!.reason!, /holds up to 2 sections.*1 of its 3 pages are left out/);
    assert.equal((await docs.settings()).sections, 2);
  }, 2);
  await withSites(async ({ sites, link }) => {
    site = { "/": page("Home", "Hi."), "/llms.txt": { body: Array.from({ length: MAX_PAGES + 4 }, (_, i) => `[x](/p${i})`).join(" ") } };
    hits = [];
    await link(at("/"));
    const [linked] = await sites.list();
    assert.equal(linked!.found, MAX_PAGES);
    assert.match(linked!.reason!, /lists 5 more pages than the 300 read/);
    for (let i = 0; i < MAX_PAGES; i++) site[`/p${i}`] = { status: 500 };
    await sites.delete(linked!.id);
    hits = [];
    await link(at("/"));
    assert.match((await sites.list())[0]!.reason!, /^stopped after 5 pages in a row couldn't be read: the site answered 500$/);
    assert.equal(asked().filter((u) => u!.startsWith("/p")).length, 5);
  });
});

test("a private address given as a site is linked but never read, and nothing on this machine is asked", () => withSites(async ({ sites }) => {
  const readings = new SiteReadings({ documentsOf: (d) => new Documents(d), fetch: { ...options(), hosts: [] } });
  for (const url of [`https://127.0.0.1/`, "https://inner.test/", "localhost"]) await readings.start((f) => f(sites.db), await sites.add({ url, rightToCopy: true }));
  assert.deepEqual((await sites.list()).map((s) => [s.status, s.reason]), Array(3).fill(["failed", "only public websites can be linked"]));
  assert.deepEqual(hits, []);
}));

test("an address is https, with no sign-in or query; a site is linked once in a space", () => withSites(async ({ sites }) => {
  for (const url of ["http://a.example", "ftp://a.example", "https://u:p@a.example", "https://a.example/?key=1", "", "https://", "javascript:alert(1)"]) {
    await assert.rejects(sites.add({ url, rightToCopy: true }), InvalidMemory, url);
  }
  await sites.add({ url: "docs.a.example/guide#top", rightToCopy: true });
  assert.equal((await sites.list())[0]!.url, "https://docs.a.example/guide");
  await assert.rejects(sites.add({ url: "https://docs.a.example/guide", rightToCopy: true }), Conflict);
  await sites.add({ url: "https://docs.a.example/guide", space: "household", rightToCopy: true });
}));

test("a site is linked only by someone who confirms the right to copy it, and it keeps who did and when", () => withSites(async ({ db, sites }) => {
  for (const said of [{}, { rightToCopy: false }, { rightToCopy: "true" }]) {
    await assert.rejects(sites.add({ url: "https://a.example", ...said }), { name: "Error", message: /^rightToCopy: / }, JSON.stringify(said));
  }
  assert.deepEqual(await sites.list(), []);
  await sites.add({ url: "https://a.example", rightToCopy: true });
  const [linked] = await sites.list();
  assert.equal(linked!.addedBy, firstName);
  assert.ok(Math.abs(Date.now() - linked!.confirmedAt!.getTime()) < 60_000);
  await assert.rejects(db.query("update document_site set confirmed_at = null"), /permission denied/);
}));

// ---- The monthly allowance ----

const used = async (docs: Documents) => (await docs.settings()).allowance!.used;

test("each request to a site takes a unit of the month's allowance, whether or not the page changed", () => withSites(async ({ docs, link, read }) => {
  site["/robots.txt"] = { body: "User-agent: *" };
  site["/"] = { type: HTML, body: '<main><h1>Home</h1><p>Hello.</p><a href="/a">A</a><a href="/old">Old</a></main>' };
  site["/a"] = page("A", "First page.");
  site["/old"] = { status: 302, headers: { location: "/a" } };
  const id = await link(at("/"));
  assert.equal(await used(docs), hits.length);
  assert.ok(asked().includes("/robots.txt") && asked().includes("/old"));
  await read(id);
  assert.equal(await used(docs), hits.length, "a page that hasn't changed was still asked for");
}, null, 100));

test("a reading that uses up the allowance stops, keeps what it has, and says why and when it can go on", () => withSites(async ({ docs, sites, link, paths }) => {
  site["/llms.txt"] = { body: ["a", "b", "c", "d"].map((p) => `- [${p}](/${p})`).join("\n") };
  site["/"] = page("Home", "Hello.");
  for (const p of ["a", "b", "c", "d"]) site[`/${p}`] = page(p, `Words of ${p}.`);
  // Before a page of the list: robots.txt, the home page, llms.txt and the sitemap.
  const id = await link(at("/"));
  const [linked] = await sites.list();
  assert.deepEqual([linked!.status, linked!.found, linked!.read], ["done", 5, 3]);
  assert.match(linked!.reason!, /^this month's allowance of docs work is used up, and linking and refreshing work again on [A-Z][a-z]+ 1, 20\d\d \(UTC\); 2 of its 5 pages weren't read$/);
  assert.deepEqual(await paths(), ["/a.md", "/b.md", ".md"].sort());
  assert.equal(hits.length, 6);
  const again = { name: "Error", message: /^this month's allowance of docs work is used up, and linking and refreshing work again on / };
  await assert.rejects(sites.add({ url: "https://b.example", rightToCopy: true }), again);
  await assert.rejects(sites.refresh(id), again);
  assert.equal((await sites.list())[0]!.status, "done", "a refused refresh changes nothing");
  assert.equal((await docs.search({ query: "words of b" }, null)).length, 1);
  await sites.delete(id);
  assert.equal(await used(docs), 6, "removing a site gives nothing back");
}, null, 6));

test("a slow site takes a unit for each second it is waited for, also those of its last request", () => withSites(async ({ docs, sites, link }) => {
  site["/llms.txt"] = { body: "- [a](/a)", afterMs: 1500 };
  site["/a"] = { ...page("A", "Slow words."), afterMs: 1500 };
  await link(at("/llms.txt"));
  assert.deepEqual(asked(), ["/robots.txt", "/llms.txt", "/a"]);
  assert.equal((await sites.list())[0]!.pages, 1);
  assert.equal(await used(docs), 4, "just over three seconds, though only three were allowed");
}, null, 3));

test("the wait a site's robots.txt asks for between pages takes its seconds too, and stops the reading in time", () => withSites(async ({ docs, sites, link, paths }) => {
  site["/robots.txt"] = { body: "User-agent: *\nCrawl-delay: 2" };
  site["/llms.txt"] = { body: "- [a](/a)\n- [b](/b)" };
  for (const p of ["a", "b"]) site[`/${p}`] = page(p, `Words of ${p}.`);
  const started = Date.now();
  await link(at("/llms.txt"));
  assert.deepEqual(asked(), ["/robots.txt", "/llms.txt", "/a"]);
  assert.ok(Date.now() - started < 5500, "it doesn't wait for a page it has no units left for");
  assert.deepEqual(await paths(), ["/a.md"]);
  assert.match((await sites.list())[0]!.reason!, /used up.*; 1 of its 2 pages wasn't read$/);
  assert.equal(await used(docs), 5);
}, null, 5));

test("a refresh that uses up the allowance leaves the pages it didn't reach as they were", () => withSites(async ({ sites, link, read, paths }) => {
  site["/llms.txt"] = { body: "- [a](/a)\n- [b](/b)" };
  for (const p of ["", "a", "b"]) site[`/${p}`] = page(p || "Home", `Words of ${p}.`);
  const id = await link(at("/")), all = await paths();
  const spent = hits.length;
  await read(id);
  assert.equal(hits.length, spent + 5);
  assert.deepEqual(await paths(), all);
  assert.match((await sites.list())[0]!.reason!, /1 of its 3 pages wasn't read$/);
}, null, 11));

test("a reading that finds the allowance used up before its first page fails with the reason", () => withSites(async ({ sites, link, paths }) => {
  site["/"] = page("Home", "Hello.");
  await link(at("/"));
  const [linked] = await sites.list();
  assert.equal(linked!.status, "failed");
  assert.match(linked!.reason!, /^this month's allowance of docs work is used up/);
  assert.deepEqual(await paths(), []);
}, null, 2));

test("a site has a document's permissions: members see it, whoever linked it, the manager and the brain owner change it", () => withSites(async ({ db, docs, sites, link }) => {
  site["/"] = page("Home", "Shared words.");
  const mine = await link(at("/")), shared = await link(at("/"), "household");
  await as(db, other.id);
  assert.deepEqual((await sites.list()).map((s) => [s.id, s.canChange]), [[shared, false]]);
  await assert.rejects(sites.delete(mine), NotFound);
  await assert.rejects(sites.delete(shared), Forbidden);
  await assert.rejects(sites.refresh(shared), Forbidden);
  assert.equal((await docs.search({ query: "shared words" }, null)).length, 1);
  const theirs = (await sites.add({ url: "https://b.example", space: "household", rightToCopy: true })).id;
  await as(db, 1);
  await assert.rejects(sites.refresh(theirs), Conflict, "it is being read");
  await sites.delete(theirs);
  await sites.delete(shared);
  assert.deepEqual((await sites.list()).map((s) => s.id), [mine]);
  assert.equal((await docs.settings()).documents, 1);
}));

test("with documents off no site is linked or refreshed, and turning them off stops one being read", () => withSites(async ({ docs, sites, link }) => {
  site["/"] = page("Home", "Hi.");
  const id = await link(at("/"));
  const next = await sites.refresh(id);
  await docs.turn(false);
  await new SiteReadings({ documentsOf: (d) => new Documents(d), fetch: options() }).start((f) => f(docs.db), next);
  assert.deepEqual([(await sites.list())[0]!.status, (await sites.list())[0]!.reason], ["failed", "documents were turned off"]);
  await assert.rejects(sites.refresh(id), Forbidden);
  await assert.rejects(sites.add({ url: "https://b.example", rightToCopy: true }), Forbidden);
  await sites.delete(id);
}));

test("a site removed while it is read stays removed, and one whose process stopped is interrupted and can go on", () => withSites(async ({ db, docs, sites }) => {
  site["/"] = page("Home", "Hi.");
  const gone = await sites.add({ url: at("/"), rightToCopy: true });
  await sites.delete(gone.id);
  await new SiteReadings({ documentsOf: (d) => new Documents(d), fetch: options() }).start((f) => f(db), gone);
  assert.equal((await docs.settings()).documents, 0);
  const { id } = await sites.add({ url: at("/"), rightToCopy: true });
  await db.query("update document_site set beat_at = now() - interval '2 minutes' where id = $1", [id]);
  assert.equal((await sites.list())[0]!.status, "interrupted");
  await sites.refresh(id);
  assert.equal((await sites.list())[0]!.status, "reading");
}));

test("a file and a site's page never replace each other, and a key on a public page isn't refused", () => withSites(async ({ docs, link }) => {
  site["/"] = page("Home", `Set AWS_ACCESS_KEY_ID to ${fake.awsKey()}.`);
  await link(at("/"));
  const [refused] = await docs.add({ files: [{ path: `docs.test_${port}.md`, content: "mine" }] });
  assert.deepEqual([refused!.result, refused!.reason], ["refused", "a page of a linked site is at that path"]);
  assert.equal((await docs.search({ query: "AWS_ACCESS_KEY_ID" }, null)).length, 1);
}));

test("the HTTP API links, lists, refreshes and removes a site; the export has its address and not its pages; nothing of it is logged", async () => {
  const lines: string[] = [], real = console.error;
  console.error = (line: string) => void lines.push(line);
  try {
    await withServer(async ({ base, db }) => {
      const call = async (method: string, path: string, body?: unknown, bearer = token) => {
        const res = await fetch(`${base}/api/documents${path}`, { method, headers: { authorization: `Bearer ${bearer}` }, body: body === undefined ? undefined : JSON.stringify(body) });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
      };
      assert.equal((await fetch(`${base}/api/documents/sites`)).status, 401);
      assert.equal((await call("POST", "/sites", { url: at("/"), rightToCopy: true })).status, 403);
      await call("PUT", "/settings", { on: true });
      assert.equal((await call("POST", "/sites", { url: "http://a.example", rightToCopy: true })).status, 400);
      const unconfirmed = await call("POST", "/sites", { url: at("/") });
      assert.deepEqual([unconfirmed.status, unconfirmed.body.error], [400, "rightToCopy: send true to confirm that you have the right to copy this site into the brain and are responsible for it"]);
      const made = await call("POST", "/sites", { url: at("/"), space: "household", rightToCopy: true });
      assert.equal(made.status, 202);
      assert.deepEqual(Object.keys(made.body), ["id"], "the reading's own id stays here");
      const { reading } = (await db.query("select reading from document_site")).rows[0];
      site["/"] = page("Home", "Words from the site.");
      await new SiteReadings({ documentsOf: (d) => new Documents(d), fetch: options() }).start((f) => f(db), { id: made.body.id, reading, url: at("/") });
      assert.equal((await call("GET", "/sites", undefined, other.token)).body.sites[0].pages, 1);
      assert.equal((await call("GET", "/search?q=words%20from%20the%20site")).body.sections[0].url, at("/"));
      assert.deepEqual((await call("GET", "")).body.documents, [], "pages aren't listed as files");
      assert.deepEqual((await call("GET", "/export")).body, { documents: [], sites: [{ space: "household", url: at("/") }] });
      assert.equal((await call("POST", `/sites/${made.body.id}/refresh`, undefined, other.token)).status, 403);
      assert.equal((await call("POST", `/sites/${made.body.id}/refresh`)).status, 202);
      assert.equal((await call("POST", `/sites/${made.body.id}/refresh`)).status, 409);
      assert.equal((await call("DELETE", "/sites/nope")).status, 404);
      assert.equal((await call("DELETE", `/sites/${made.body.id}`)).status, 204);
      await call("POST", "/sites", { url: at("/"), rightToCopy: true });
      await call("DELETE", "");
      assert.deepEqual((await call("GET", "/sites")).body.sites, [], "deleting every document removes the sites too");
    });
  } finally {
    console.error = real;
  }
  assert.ok(!lines.some((l) => l.includes("docs.test")), lines.join("\n"));
});
