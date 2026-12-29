// Documentation sites a person linked: their pages are read once, kept as documents and found as documents are, and read
// again when the person asks (db/migrations/*_document_sites.sql). Which pages: those the site's llms.txt lists, then its
// sitemap's, or else the ones its first page links to; always on that site and under the address given.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Documents } from "./documents.ts";
import type { Scope } from "./embeddings.ts";
import { readHtml } from "./html.ts";
import { logError } from "./log.ts";
import { AllowanceUsedUp, Conflict, Forbidden, InvalidMemory, NotFound, type Queryable } from "./memory.ts";
import { SiteFetch, SiteRefused, type Fetched, type SiteFetchOptions } from "./site-fetch.ts";

export const MAX_PAGES = 300;
export const MAX_SITES = 20;
const MAX_READING_MS = 30 * 60_000;
// A site that fails this many pages in a row has gone away, or wants no more visits.
const MAX_FAILURES = 5;
const MAX_SITEMAPS = 10;
const BEAT_MS = 15_000;
const STALE = "60 seconds";

export type Site = {
  id: string; space: string; url: string; status: "reading" | "done" | "failed" | "interrupted"; reason: string | null;
  found: number; read: number; pages: number; sections: number; addedBy: string;
  // When addedBy confirmed that they have the right to copy it: null for a site linked before that was asked.
  confirmedAt: Date | null; createdAt: Date; readAt: Date | null; canChange: boolean;
};
/** A site whose reading the caller has just begun, for SiteReadings.start. */
export type Reading = { id: string; reading: string; url: string };

const NewSite = z.object({
  url: z.string().trim().min(1).max(2000),
  rightToCopy: z.literal(true, { error: "send true to confirm that you have the right to copy this site into the brain and are responsible for it" }),
  space: z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional(),
});

/** The address of a site as it is kept: https unless it says otherwise, with no query or fragment. */
export function siteUrl(given: string): string {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(given) && !/^[^/]+:\d+(\/|$)/.test(given) ? given : `https://${given}`);
  } catch {
    throw new InvalidMemory("url: the address of a documentation site, such as https://docs.example.com/guide");
  }
  if (url.protocol !== "https:") throw new InvalidMemory("url: only https:// addresses can be linked");
  if (url.username || url.password || url.search) throw new InvalidMemory("url: an address without a user name, password or query (the part after ?)");
  url.hash = "";
  return url.href;
}

export class Sites {
  db: Queryable;
  documents: Documents;
  constructor(db: Queryable, documents: Documents) {
    this.db = db;
    this.documents = documents;
  }

  async list(): Promise<Site[]> {
    const { rows } = await this.db.query(
      `select s.id, o.name as space, s.url, case when s.status = 'reading' and s.beat_at < now() - interval '${STALE}' then 'interrupted' else s.status end as status,
              s.reason, s.found::int, s.read::int, a.name as "addedBy", s.confirmed_at as "confirmedAt", s.created_at as "createdAt", s.read_at as "readAt", changes_document(s.owner, s.author) as "canChange",
              (select count(*)::int from document d where d.site = s.id) as pages,
              (select count(*)::int from document d join document_section x on x.document = d.id where d.site = s.id) as sections
       from document_site s join account o on o.id = s.owner join account a on a.id = s.author order by s.id`);
    return rows;
  }

  async add(input: unknown): Promise<Reading> {
    const parsed = NewSite.safeParse(input);
    if (!parsed.success) throw new InvalidMemory(parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));
    const url = siteUrl(parsed.data.url);
    const owner = await this.documents.ownerFor(parsed.data.space);
    await this.documents.needAllowance();
    await this.db.query("select pg_advisory_xact_lock(hashtext('openbrain.document_site'))");
    if ((await this.db.query("select 1 from document_site")).rows.length >= MAX_SITES) throw new InvalidMemory(`url: you can see up to ${MAX_SITES} linked sites; remove one first`);
    const reading = randomUUID();
    const { rows: [made] } = await this.db.query(
      "insert into document_site (owner, author, url, reading, confirmed_at) values ($1, viewer(), $2, $3, now()) on conflict (owner, url) do nothing returning id", [owner, url, reading]);
    if (!made) throw new Conflict("that site is already linked there: refresh it instead");
    return { id: made.id, reading, url };
  }

  /** Begins reading a site again: its pages stay as they are until each has been read. */
  async refresh(id: string): Promise<Reading> {
    const site = await this.changeable(id);
    if (!(await this.documents.settings()).on) throw new Forbidden("documents are off: the brain owner turns them on");
    await this.documents.needAllowance();
    const reading = randomUUID();
    const { rows } = await this.db.query(
      `update document_site set status = 'reading', reason = null, found = 0, read = 0, reading = $2, beat_at = now()
       where id = $1 and (status <> 'reading' or beat_at < now() - interval '${STALE}') returning id`, [id, reading]);
    if (!rows.length) throw new Conflict("that site is being read already");
    return { id, reading, url: site.url };
  }

  async delete(id: string): Promise<void> {
    await this.changeable(id);
    await this.db.query("delete from document_site where id = $1", [id]);
  }

  private async changeable(id: string): Promise<{ url: string }> {
    const { rows: [site] } = z.uuid().safeParse(id).success
      ? await this.db.query("select url, changes_document(owner, author) as mine from document_site where id = $1", [id]) : { rows: [] };
    if (!site) throw new NotFound(`No linked site ${id}.`);
    if (!site.mine) throw new Forbidden("a linked site is refreshed or removed only by whoever linked it, its space's manager or the brain owner, and by a tool whose token is limited only where it may write");
    return site;
  }
}

/** Runs readings in this process, one after another, as the person who asked for each. */
export class SiteReadings {
  private last: Promise<void> = Promise.resolve();
  private stopping = new AbortController();
  private opts: { documentsOf: (db: Queryable) => Documents; fetch?: Omit<SiteFetchOptions, "signal" | "beforeRequest">; onPages?: () => void };
  constructor(opts: SiteReadings["opts"]) {
    this.opts = opts;
  }

  /** scope is the person's own access to the database, a transaction each time. It never rejects: how it ended is on the site. */
  start(scope: Scope, site: Reading): Promise<void> {
    const beating = setInterval(() => void this.update(scope, site, "beat_at = now()").catch(() => {}), BEAT_MS);
    beating.unref();
    return this.last = this.last.then(() => this.read(scope, site)).finally(() => clearInterval(beating));
  }

  stop() {
    this.stopping.abort();
  }

  // Whether the site is still there, and still this reading's to write to.
  private async update(scope: Scope, { id, reading }: Reading, set: string, values: unknown[] = []): Promise<boolean> {
    return (await scope((db) => db.query(`update document_site set ${set} where id = $1 and reading = $2 returning id`, [id, reading, ...values]))).rows.length > 0;
  }

  private async read(scope: Scope, site: Reading): Promise<void> {
    const signal = AbortSignal.any([this.stopping.signal, AbortSignal.timeout(MAX_READING_MS)]);
    const finish = (status: "done" | "failed", reason: string | null) =>
      this.update(scope, site, "status = $3, reason = $4, read_at = now()", [status, reason]);
    // A unit of the month's allowance for each second the reading has taken, waits included, and at least one for each
    // request. What is left is looked at before each wait and request, so a reading goes past it by one of them at most.
    const began = performance.now();
    let requests = 0, counted = 0;
    const count = async (documents: Documents) => {
      const units = Math.max(requests, Math.ceil((performance.now() - began) / 1000)) - counted;
      if (units <= 0) return;
      await documents.countWork(units);
      counted += units;
    };
    const beforeRequest = async () => {
      if (requests) await scope((db) => count(this.opts.documentsOf(db)));
      await scope((db) => this.opts.documentsOf(db).needAllowance());
      requests++;
      await scope((db) => count(this.opts.documentsOf(db)));
    };
    try {
      const web = new SiteFetch({ ...this.opts.fetch, signal, beforeRequest });
      const { pages, more } = await findPages(web, new URL(site.url));
      if (!(await this.update(scope, site, "found = $3", [pages.length]))) return;
      const notes: string[] = more ? [`the site lists ${more} more ${more === 1 ? "page" : "pages"} than the ${MAX_PAGES} read; link a part of it by its address instead`] : [];
      const gone = new Set<string>();
      let failed = 0, inARow = 0, first = "";
      const failure = (why: string, count: boolean) => { failed++; first ||= why; inARow = count ? inARow + 1 : 0; };
      for (const [i, page] of pages.entries()) {
        if (signal.aborted) throw signal.reason;
        try {
          const got = page.got ?? await web.get(page.read ?? page.url);
          const text = got.status === 200 && got.url.host === page.url.host ? textOf(got).markdown : "";
          if (text) {
            const full = await scope((db) => this.opts.documentsOf(db).putPage(site.id, pathOf(page.url), page.url.href, text));
            if (full) { notes.push(`${full}; ${pages.length - i} of its ${pages.length} pages are left out`); break; }
            this.opts.onPages?.();
            inARow = 0;
          } else {
            if (got.status === 404 || got.status === 410) gone.add(pathOf(page.url));
            failure(got.status === 200 ? "it has no text to read here" : `the site answered ${got.status}`, got.status >= 500 || got.status === 429);
          }
        } catch (e) {
          if (e instanceof AllowanceUsedUp && i > 0) {
            notes.push(`${e.message}; ${pages.length - i} of its ${pages.length} pages ${pages.length - i === 1 ? "wasn't" : "weren't"} read`);
            break;
          }
          if (!(e instanceof SiteRefused)) throw e;
          failure(e.message, true);
        }
        if (inARow >= MAX_FAILURES) throw new SiteRefused(`stopped after ${MAX_FAILURES} pages in a row couldn't be read: ${first}`);
        if (!(await this.update(scope, site, "read = $3", [i + 1]))) return;
      }
      if (failed === pages.length) throw new SiteRefused(first);
      // Pages the site no longer has go; one that only failed this time stays as it was.
      const kept = pages.map((p) => pathOf(p.url)).filter((path) => !gone.has(path));
      await scope((db) => db.query("delete from document where site = $1 and path <> all ($2::text[])", [site.id, kept]));
      if (failed) notes.push(`${failed} ${failed === 1 ? "page" : "pages"} couldn't be read (the first: ${first})`);
      await finish("done", notes.length ? notes.join("; ") : null);
    } catch (e) {
      if (this.stopping.signal.aborted) return;
      // Its address and what went wrong are for the person, on the site; the log gets only the class of an error of ours.
      const known = signal.aborted ? "it took longer than 30 minutes; refresh to go on" : e instanceof SiteRefused || e instanceof Forbidden || e instanceof AllowanceUsedUp ? e.message : null;
      if (!known) logError("reading a linked site failed", e);
      await finish("failed", known ?? "something went wrong here; try again later").catch((f) => logError("a linked site's failure could not be recorded", f));
    } finally {
      // The last request's own time.
      if (requests) await scope((db) => count(this.opts.documentsOf(db))).catch((e) => { if (!this.stopping.signal.aborted) logError("a linked site's time could not be counted", e); });
    }
  }
}

// A page's address, and where its text is read when that is another address (its Markdown), or the page already read.
type Found = { url: URL; read?: URL; got?: Fetched };

/** The pages to read, the given address first, at most MAX_PAGES, and how many more there were. */
export async function findPages(web: SiteFetch, given: URL): Promise<{ pages: Found[]; more: number }> {
  const start = await web.get(given);
  // A documentation address that moved to another site, as /docs to docs.example.com, is read there.
  const base = start.url.host === given.host ? given : start.url;
  const under = scopeOf(base);
  const isList = /\/llms\.txt$/.test(given.pathname);
  // The folder of a site's pages can have no page of its own: its pages are in the site's lists all the same.
  const { markdown, links } = start.status === 200 ? textOf(start) : { markdown: "", links: [] };
  const pages = new Map<string, Found>();
  if (markdown && !isList) pages.set(pathOf(start.url), { url: start.url, got: start });
  const before = pages.size;
  const pageAt = (from: URL, href: string): URL | null => {
    const url = URL.parse(href, from.href);
    if (!url || url.host !== base.host || url.protocol !== "https:" || url.search || !inScope(url.pathname, under)
      || NOT_A_PAGE.test(url.pathname) || BUNDLE.test(url.pathname)) return null;
    url.hash = "";
    return url;
  };
  const take = (from: URL, hrefs: string[]) => {
    for (const href of hrefs) {
      const url = pageAt(from, href);
      if (url && !pages.has(pathOf(url))) pages.set(pathOf(url), { url });
    }
  };
  // A site without a list answers 404, or its home page: neither names a page.
  const list = async (at: string) => {
    try {
      const got = await web.get(new URL(at, base), "text/plain, text/markdown, application/xml, text/xml, */*;q=0.1");
      return got.status === 200 && got.type !== "text/html" ? got : null;
    } catch (e) {
      if (e instanceof SiteRefused || e instanceof TypeError) return null;
      throw e;
    }
  };
  // Both kinds of list are looked for in the folder given, then in each above it: a project's documentation can be one
  // folder of a site.
  const folders = under.split("/").slice(0, -1).map((_, i, all) => `${all.slice(0, i + 1).join("/")}/`).reverse();
  if (isList) take(start.url, markdownLinks(start.text));
  else for (const folder of folders) {
    const found = await list(`${folder}llms.txt`);
    if (found) take(found.url, markdownLinks(found.text));
    if (pages.size > before) break;
  }
  // What llms.txt lists comes first. It can be a few pages of many, so the sitemap's come after.
  if (!isList || pages.size === before) {
    const maps = new Set([...await web.sitemaps(base), ...folders.map((folder) => new URL(`${folder}sitemap.xml`, base).href)]);
    let tried = 0, listed = false;
    // A sitemap can name others, which join the end of the set while it is gone through.
    for (const at of maps) {
      if (tried === MAX_SITEMAPS || pages.size > MAX_PAGES) break;
      if (URL.parse(at, base.href)?.host !== base.host) continue;
      // Once one lists pages here, those only guessed at aren't asked for.
      if (listed && folders.some((folder) => at === new URL(`${folder}sitemap.xml`, base).href)) continue;
      tried++;
      const map = await list(at);
      if (!map) continue;
      const entries = [...map.text.matchAll(/<loc>\s*(?:<!\[CDATA\[\s*)?([^<\]\s]+)([\s\S]*?)(?=<loc>|$)/g)]
        .map((m) => ({ href: unescaped(m[1]!), translations: [...m[2]!.matchAll(/\bhreflang=[^<>]{1,200}?\bhref=["']([^"'<>]+)/g)].map((t) => unescaped(t[1]!)) }));
      if (/<sitemapindex[\s>]/.test(map.text)) { for (const e of entries) maps.add(e.href); continue; }
      for (const { href, translations } of entries) {
        const url = pageAt(map.url, href);
        if (!url) continue;
        listed = true;
        const path = pathOf(url), known = pages.get(path);
        // llms.txt often gives a page's Markdown: that is what is read, and this is the page's own address.
        if (known) { if (!known.got && known.url.href !== url.href) pages.set(path, { url, read: known.read ?? known.url }); continue; }
        const others = translations.map((t) => pageAt(map.url, t)).filter((t) => t !== null).map(pathOf);
        if (!others.some((other) => other !== path && pages.has(other))) pages.set(path, { url });
      }
    }
  }
  if (pages.size === before) take(start.url, links);
  if (!pages.size) throw new SiteRefused(start.status === 200 ? "no pages with text were found at that address" : `the site answered ${start.status} at that address`);
  return { pages: [...pages.values()].slice(0, MAX_PAGES), more: Math.max(0, pages.size - MAX_PAGES) };
}

const unescaped = (href: string) => href.replaceAll("&amp;", "&");
// A whole site's text in one file, as llms-full.txt, or a list of its pages: never a page itself.
const BUNDLE = /\/(llms[^/]*\.(txt|mdx?)|_llms-txt\/[^/]*)$/i;
// An address that ends in the name of a file that isn't a page, such as .png or .zip. A version (/v1.2) isn't one.
const NOT_A_PAGE = /\.(?!(?:html?|mdx?|markdown|txt|php|aspx?)$)[a-z][a-z0-9]{1,7}$/i;
const markdownLinks = (text: string) => [...text.matchAll(/\]\(\s*<?([^()\s>]+)/g)].map((m) => m[1]!);

// The part of a site an address stands for: /docs is /docs/ and what is under it, /docs/intro.html is /docs/.
const scopeOf = ({ pathname }: URL) => (pathname.endsWith("/") ? pathname : /\.[a-z]+$/i.test(pathname) ? pathname.replace(/[^/]*$/, "") : `${pathname}/`);
const inScope = (path: string, under: string) => path.startsWith(under) || `${path}/` === under;

// Generated Markdown can link each heading to itself, or end one in an escaped space or its {#id}.
const plainHeadings = (text: string) => text.replace(/^(#{1,6} )(.*)$/gm, (_, marks: string, rest: string) => {
  let words = rest.trim();
  while (words.endsWith("&#x20;")) words = words.slice(0, -"&#x20;".length).trimEnd();
  words = words.replace(/ \{#[\w-]+\}$/, "");
  return marks + words.replace(/^\[(.+)\]\(#[^()\s]*\)$/, "$1");
});

function textOf({ type, text }: Fetched): { markdown: string; links: string[] } {
  if (type === "text/html" || type === "application/xhtml+xml") return readHtml(text);
  if (type === "text/markdown" || type === "text/x-markdown" || type === "text/plain") return { markdown: plainHeadings(text.trim()), links: markdownLinks(text) };
  return { markdown: "", links: [] };
}

/** The path a page is kept at: its site and address, as a Markdown file. /guide, /guide/, /guide.html and /guide.md are one page. */
export function pathOf(url: URL): string {
  let path = url.pathname;
  try {
    const decoded = decodeURI(path);
    if (!/[\u0000-\u001f\u007f\\]/.test(decoded)) path = decoded;
  } catch { /* kept as it is written */ }
  const parts = path.split("/").filter((p) => p && p !== "." && p !== "..");
  const name = [url.host.replace(":", "_"), ...parts].join("/").replace(/\.(html?|mdx?|markdown|txt)$/i, "").replace(/\/index$/, "");
  return `${name.slice(0, 297).toWellFormed()}.md`;
}
