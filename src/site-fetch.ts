// Fetches the pages of a public website for a person who linked it (src/sites.ts). The address comes from a person and
// the site decides where it redirects, so nothing here reaches a machine that isn't public: every address a name
// resolves to is checked, and the connection goes to an address that was checked, on every request and redirect.
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { createGunzip } from "node:zlib";

/** Why a site or a page can't be read, in words for the person who linked it. */
export class SiteRefused extends Error {}

export const USER_AGENT = "openbrain-docs/1.0 (reads documentation a person linked)";
const MAX_REDIRECTS = 5;
const REQUEST_MS = 15_000;
export const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const PACE_MS = 1000;
// A site that asks for longer between requests than this isn't read: a visit would take hours.
const MAX_CRAWL_DELAY_S = 30;

const closed = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) closed.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) closed.addSubnet(net, bits, "ipv6");
// Public IPv6 is all in here; loopback, link-local, unique local, IPv4-mapped and NAT64 addresses are outside it.
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");

/** Whether an IP address is one anyone on the internet reaches: not private, loopback, link-local, reserved or multicast. */
export const isPublicAddress = (ip: string): boolean =>
  isIP(ip) === 4 ? !closed.check(ip, "ipv4") : isIP(ip) === 6 && global6.check(ip, "ipv6") && !closed.check(ip, "ipv6");

export type Lookup = (host: string) => Promise<LookupAddress[]>;
const systemLookup: Lookup = (host) => new Promise((resolve, reject) => dnsLookup(host, { all: true }, (e, found) => (e ? reject(e) : resolve(found))));

export type SiteFetchOptions = {
  // Hosts (host or host:port) that are read although they aren't public, from DOCUMENT_SITE_HOSTS: the operator's own.
  hosts?: string[];
  lookup?: Lookup; ca?: string; paceMs?: number; signal?: AbortSignal;
  // Called before each request and the wait for its turn. When it throws, neither happens.
  beforeRequest?: () => Promise<void>;
};
export type Fetched = { status: number; url: URL; type: string; text: string };

/** The hosts an operator lets people link although they are on a private network, from DOCUMENT_SITE_HOSTS. */
export const siteHostsFromEnv = (env: Record<string, string | undefined>): string[] =>
  (env.DOCUMENT_SITE_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);

/** Reads one site, one request at a time and no faster than it asks for, keeping to its robots.txt. */
export class SiteFetch {
  private opts: SiteFetchOptions;
  private robots = new Map<string, Promise<Robots>>();
  private last = 0;
  constructor(opts: SiteFetchOptions = {}) {
    this.opts = opts;
  }

  /** A page after its redirects. Throws SiteRefused where it can't or mustn't be read. */
  async get(from: URL, accept = "text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.1"): Promise<Fetched> {
    let url = from;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const robots = await this.robotsOf(url);
      if (!robots.allows(url.pathname)) throw new SiteRefused("the site's robots.txt asks for this page not to be read");
      const res = await this.once(url, accept, robots.delayMs);
      if (!res.location) return res;
      url = nextOf(url, res.location);
    }
    throw new SiteRefused("the page redirects too many times");
  }

  /** The sitemaps the site's robots.txt names. */
  async sitemaps(url: URL): Promise<string[]> {
    return (await this.robotsOf(url)).sitemaps;
  }

  private robotsOf(url: URL): Promise<Robots> {
    let robots = this.robots.get(url.origin);
    if (!robots) this.robots.set(url.origin, robots = this.readRobots(new URL("/robots.txt", url)));
    return robots;
  }

  // As RFC 9309 has it: a site without a robots.txt may be read, and one whose robots.txt fails may not.
  private async readRobots(at: URL): Promise<Robots> {
    let url = at;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await this.once(url, "text/plain", 0);
      if (res.location) { url = nextOf(url, res.location); continue; }
      if (res.status >= 500 || res.status === 429) throw new SiteRefused("the site's robots.txt can't be read just now; try again later");
      return parseRobots(res.status === 200 ? res.text : "");
    }
    return parseRobots("");
  }

  private async once(url: URL, accept: string, delayMs: number): Promise<Fetched & { location?: string }> {
    const known = (this.opts.hosts ?? []).includes(url.host);
    checkUrl(url, known);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    // A name is checked as it is looked up for the connection itself; an address is never looked up, so it is checked here.
    if (!known && isIP(host) && !isPublicAddress(host)) throw notPublic();
    await this.opts.beforeRequest?.();
    await this.pace(delayMs);
    const timeout = AbortSignal.timeout(REQUEST_MS);
    const signal = this.opts.signal ? AbortSignal.any([this.opts.signal, timeout]) : timeout;
    try {
      return await new Promise((resolve, reject) => {
        const req = request({
          host, port: url.port || 443, path: url.pathname + url.search, servername: isIP(host) ? undefined : host, agent: false, signal,
          ca: this.opts.ca, lookup: checkedLookup(this.opts.lookup ?? systemLookup, known),
          headers: { host: url.host, "user-agent": USER_AGENT, accept, "accept-encoding": "gzip" },
        }, (res) => {
          const status = res.statusCode ?? 0, location = status >= 300 && status < 400 ? res.headers.location : undefined;
          const type = (res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
          if (location) { res.destroy(); return resolve({ status, url, type, text: "", location }); }
          const body = res.headers["content-encoding"] === "gzip" ? res.pipe(createGunzip()) : res;
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("error", reject);
          body.on("error", reject);
          body.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_PAGE_BYTES) { req.destroy(); return reject(new SiteRefused("the page is larger than 5 MB")); }
            chunks.push(chunk);
          });
          body.on("end", () => resolve({ status, url, type, text: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", reject);
        req.end();
      });
    } catch (e) {
      if (e instanceof SiteRefused || this.opts.signal?.aborted) throw e;
      if (timeout.aborted) throw new SiteRefused("the site took too long to answer");
      const code = (e as { code?: string }).code ?? "";
      throw new SiteRefused(code === "ENOTFOUND" || code === "ENODATA" ? "no site has that address"
        : /CERT|SELF_SIGNED|TLS|SSL|ALTNAME/.test(code) ? "the site's certificate can't be trusted" : "the site didn't answer");
    }
  }

  private async pace(delayMs: number) {
    const wait = this.last + Math.max(delayMs, this.opts.paceMs ?? PACE_MS) - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.last = Date.now();
  }
}

const notPublic = () => new SiteRefused("only public websites can be linked");

function nextOf(url: URL, location: string): URL {
  try {
    return new URL(location, url);
  } catch {
    throw new SiteRefused("the page redirects to an address that can't be read");
  }
}

function checkUrl(url: URL, known: boolean) {
  if (url.protocol !== "https:") throw new SiteRefused("only https:// addresses can be read");
  if (url.username || url.password) throw new SiteRefused("an address with a user name or password in it can't be read");
  if (url.port && !known) throw new SiteRefused("only public websites can be linked, on the usual port");
}

// Every address of the name is checked, and only those are given to the connection, so a name that answers differently a
// moment later changes nothing.
const checkedLookup = (lookup: Lookup, known: boolean): LookupFunction => (host, options, done) => {
  lookup(host).then((found) => {
    if (!found.length) return done(Object.assign(new Error("no address"), { code: "ENOTFOUND" }), "", 0);
    if (!known && !found.every((a) => isPublicAddress(a.address))) return done(notPublic(), "", 0);
    if (options.all) done(null, found);
    else done(null, found[0]!.address, found[0]!.family);
  }, (e) => done(e, "", 0));
};

export type Robots = { allows: (path: string) => boolean; delayMs: number; sitemaps: string[] };

/** A robots.txt as it applies to USER_AGENT: its own group, else the one for every agent. The longest rule that matches wins. */
export function parseRobots(text: string): Robots {
  const me = USER_AGENT.split("/")[0]!;
  const sitemaps: string[] = [];
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[]; delay: number }[] = [];
  let naming = false;
  for (const line of text.replace(/^\uFEFF/, "").split(/\r\n?|\n/).slice(0, 10_000)) {
    const m = line.replace(/#.*$/, "").match(/^\s*([a-z-]+)\s*:(.*)$/i);
    if (!m) continue;
    const key = m[1]!.toLowerCase(), value = m[2]!.trim();
    if (key === "sitemap") { sitemaps.push(value); continue; }
    if (key === "user-agent") {
      if (!naming) groups.push({ agents: [], rules: [], delay: 0 });
      groups.at(-1)!.agents.push(value.toLowerCase());
      naming = true;
      continue;
    }
    naming = false;
    const group = groups.at(-1);
    if (!group) continue;
    if ((key === "allow" || key === "disallow") && value) group.rules.push({ allow: key === "allow", path: value });
    if (key === "crawl-delay" && Number(value) > 0) group.delay = Number(value);
  }
  const mine = groups.filter((g) => g.agents.includes(me));
  const used = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  const rules = used.flatMap((g) => g.rules), delay = Math.max(0, ...used.map((g) => g.delay));
  if (delay > MAX_CRAWL_DELAY_S) throw new SiteRefused("the site's robots.txt asks for longer between pages than a visit can wait");
  return {
    sitemaps, delayMs: delay * 1000,
    allows: (path) => {
      let best = { allow: true, length: -1 };
      for (const r of rules) {
        if (!matches(r.path, path)) continue;
        if (r.path.length > best.length || (r.path.length === best.length && r.allow)) best = { allow: r.allow, length: r.path.length };
      }
      return best.allow;
    },
  };
}

// A rule's * stands for anything and a $ at its end for the end of the path. Matched piece by piece, since a pattern
// made into a regular expression could be written to take for ever.
function matches(rule: string, path: string): boolean {
  const ends = rule.endsWith("$");
  const pieces = (ends ? rule.slice(0, -1) : rule).split("*");
  if (!path.startsWith(pieces[0]!)) return false;
  let at = pieces[0]!.length;
  for (const [i, piece] of pieces.entries()) {
    if (i === 0) continue;
    if (ends && i === pieces.length - 1) return path.length - piece.length >= at && path.endsWith(piece);
    const found = path.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  return !ends || at === path.length;
}
