import type { Memories, Memory } from "./memory.ts";
import type { Metrics } from "./events.ts";
import { escapeHtml as e, renderMarkdown, snippet } from "./markdown.ts";

const PAGE_SIZE = 50;

const when = new Intl.DateTimeFormat("en-CA", { dateStyle: "medium", timeStyle: "short" });
const time = (d: Date) => `<time datetime="${d.toISOString()}">${when.format(d)}</time>`;

const tagLinks = (tags: string[]) => tags.map((t) => `<a class="tag" href="/?tag=${encodeURIComponent(t)}">${e(t)}</a>`).join(" ");

const meta = (m: Memory) =>
  `<div class="meta"><span class="kind kind-${e(m.kind)}">${e(m.kind)}</span> ${time(m.createdAt)} · ${e(m.source)} ${tagLinks(m.tags)}</div>`;

function layout(title: string, body: string, q = "", signedIn = true): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(title)} · OpenBrain</title>
<style>
:root{color-scheme:light dark;--bg:#fbfaf7;--fg:#1d1c1a;--muted:#6b6862;--line:#e4e1da;--accent:#2f5d8a;--chip:#efece6;--warn:#fff4d6;--warnfg:#6b4e00;--series:#257de0;--bad:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--fg:#e9e7e2;--muted:#9a978f;--line:#2c2b28;--accent:#8db4dd;--chip:#252421;--warn:#3a3014;--warnfg:#f0d68a;--series:#338ced;--bad:#f97066}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
header{border-bottom:1px solid var(--line);padding:.75rem 1.25rem;display:flex;gap:1rem;align-items:center;flex-wrap:wrap}
header .brand{font-weight:700;color:var(--fg);letter-spacing:-.01em}
header form{flex:1;display:flex;gap:.5rem;min-width:240px}
input[type=search]{flex:1;font:inherit;padding:.45rem .7rem;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit}
button{font:inherit;padding:.45rem .9rem;border:1px solid var(--line);border-radius:8px;background:var(--chip);color:inherit;cursor:pointer}
main{max-width:1100px;margin:0 auto;padding:1.25rem;display:grid;grid-template-columns:minmax(0,1fr) 240px;gap:2rem}
@media (max-width:800px){main{grid-template-columns:1fr}aside{order:-1}}
h1{font-size:1.6rem;line-height:1.25;margin:.25rem 0 .5rem;letter-spacing:-.01em}
.list{list-style:none;padding:0;margin:0}.list li{padding:.9rem 0;border-bottom:1px solid var(--line)}
.list h2{font-size:1.05rem;margin:0 0 .15rem}.list p{margin:.25rem 0 0;color:var(--muted);font-size:.95rem}
.meta{color:var(--muted);font-size:.85rem;display:flex;gap:.4rem;flex-wrap:wrap;align-items:center}
.kind{font-size:.75rem;font-weight:600;text-transform:uppercase;letter-spacing:.04em;padding:.05rem .45rem;border-radius:4px;background:var(--chip);color:var(--fg)}
.kind-retraction{background:var(--warn);color:var(--warnfg)}
.tag{font-size:.8rem;padding:.05rem .45rem;border-radius:999px;background:var(--chip)}
aside h3{font-size:.8rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:1.25rem 0 .4rem}aside h3:first-child{margin-top:0}
aside ul{list-style:none;padding:0;margin:0;font-size:.9rem}aside li{display:flex;justify-content:space-between;padding:.1rem 0}aside li span{color:var(--muted)}
.content{margin-top:1.25rem}.content pre{background:var(--chip);padding:.75rem 1rem;border-radius:8px;overflow-x:auto;font-size:.88rem}
code{font:.9em ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--chip);padding:.05rem .3rem;border-radius:4px}pre code{background:none;padding:0}
blockquote{margin:0;padding-left:1rem;border-left:3px solid var(--line);color:var(--muted)}
.banner{background:var(--warn);color:var(--warnfg);padding:.6rem .9rem;border-radius:8px;margin-bottom:1rem}.banner a{color:inherit;text-decoration:underline}
.history{list-style:none;padding:0;margin:0;font-size:.9rem}.history li{padding:.35rem 0 .35rem .8rem;border-left:2px solid var(--line)}
.history li.here{border-left-color:var(--accent);font-weight:600}
.pager{display:flex;justify-content:space-between;padding:1rem 0}.empty{color:var(--muted);padding:2rem 0}
.filters{font-size:.9rem;color:var(--muted);margin-bottom:.5rem}
header nav{display:flex;gap:1rem;align-items:center;font-size:.95rem}header nav form{display:inline;flex:none;min-width:0}
.linkish{background:none;border:0;padding:0;color:var(--accent);font:inherit;cursor:pointer}
textarea,input[type=text],input[type=password],select{width:100%;font:inherit;padding:.5rem .7rem;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit}
textarea{min-height:5.5rem;resize:vertical}
.jot{margin-bottom:1.25rem;display:grid;gap:.5rem}.jot .row{display:flex;justify-content:space-between;align-items:center;gap:1rem;font-size:.85rem;color:var(--muted)}
.edit{margin-top:2rem;border-top:1px solid var(--line);padding-top:1rem}.edit summary{cursor:pointer;color:var(--accent)}.edit form{display:grid;gap:.5rem;margin-top:.75rem}
label{font-size:.85rem;color:var(--muted)}
.narrow{max-width:380px;margin:4rem auto;padding:0 1.25rem;display:block}.narrow form{display:grid;gap:.75rem}.error{color:var(--bad)}
.wide{display:block;max-width:1100px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:1rem;margin:0 0 2rem}
.tile{border:1px solid var(--line);border-radius:10px;padding:.8rem 1rem}.tile b{display:block;font-size:1.9rem;line-height:1.2;font-variant-numeric:tabular-nums}.tile span{color:var(--muted);font-size:.85rem}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:2rem 2.5rem}
section h2{font-size:1rem;margin:0 0 .6rem}section .sub{color:var(--muted);font-size:.85rem;margin:-.4rem 0 .6rem}
.bars{display:grid;grid-template-columns:minmax(0,max-content) 1fr;gap:4px .75rem;align-items:center;font-size:.9rem}
.bars .track{display:flex;align-items:center;gap:.4rem;min-width:0}.bars .bar{height:14px;background:var(--series);border-radius:0 4px 4px 0;min-width:2px}
.bars .n{font-variant-numeric:tabular-nums;color:var(--fg);font-size:.85rem}.bars .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chart svg{width:100%;height:auto;display:block}.chart .axis{stroke:var(--line);stroke-width:1}.chart .col{fill:var(--series)}.chart text{fill:var(--muted);font-size:11px}.chart .val{fill:var(--fg)}
table.plain{width:100%;border-collapse:collapse;font-size:.9rem}table.plain td{padding:.3rem 0;border-bottom:1px solid var(--line)}table.plain td.n{text-align:right;font-variant-numeric:tabular-nums;width:4rem}
</style></head><body>
<header><a class="brand" href="/">OpenBrain</a>
${
  signedIn
    ? `<form action="/" method="get"><input type="search" name="q" value="${e(q)}" placeholder="Search memories" aria-label="Search memories"><button>Search</button></form>
<nav><a href="/">Memories</a><a href="/metrics">Metrics</a><form method="post" action="/logout"><button class="linkish">Log out</button></form></nav>`
    : ""
}</header>
${body}
</body></html>`;
}

function facetList(title: string, items: Array<{ value: string; count: number }>, param: string): string {
  if (!items.length) return "";
  const li = items.map((i) => `<li><a href="/?${param}=${encodeURIComponent(i.value)}">${e(i.value)}</a><span>${i.count}</span></li>`).join("");
  return `<h3>${title}</h3><ul>${li}</ul>`;
}

export async function homePage(store: Memories, url: URL): Promise<string> {
  const p = url.searchParams;
  const offset = Math.max(0, Number(p.get("offset")) || 0);
  const options = {
    query: p.get("q") || undefined,
    kind: p.get("kind") || undefined,
    source: p.get("source") || undefined,
    tags: p.getAll("tag").filter(Boolean),
    includeSuperseded: p.get("all") === "true",
    limit: PAGE_SIZE,
    offset,
  };
  const [memories, facets] = await Promise.all([store.search(options), store.facets()]);

  const active = [
    options.kind && `kind <strong>${e(options.kind)}</strong>`,
    options.source && `source <strong>${e(options.source)}</strong>`,
    ...options.tags.map((t) => `tag <strong>${e(t)}</strong>`),
    options.includeSuperseded && "including superseded",
  ].filter(Boolean);
  const filters = active.length ? `<div class="filters">Filtered by ${active.join(", ")} · <a href="/">clear</a></div>` : "";

  const items = memories
    .map(
      (m) => `<li><h2><a href="/m/${m.id}">${e(m.title)}</a></h2>${meta(m)}${m.qualifiers ? `<div class="meta">${e(m.qualifiers)}</div>` : ""}${m.supersededBy ? `<div class="meta">superseded</div>` : ""}<p>${e(snippet(m.content))}</p></li>`,
    )
    .join("");

  const page = (o: number) => {
    const next = new URLSearchParams(p);
    next.set("offset", String(o));
    return `/?${next}`;
  };
  const pager = `<div class="pager">${offset > 0 ? `<a href="${page(Math.max(0, offset - PAGE_SIZE))}">← Newer</a>` : "<span></span>"}${
    memories.length === PAGE_SIZE ? `<a href="${page(offset + PAGE_SIZE)}">Older →</a>` : ""
  }</div>`;

  const allToggle = new URLSearchParams(p);
  if (options.includeSuperseded) allToggle.delete("all");
  else allToggle.set("all", "true");
  allToggle.delete("offset");

  const jot = `<form class="jot" method="post" action="/memories">
<textarea name="content" required placeholder="Jot something down. First line is the title. Start with decision:, idea:, fact: … to set the kind. #tags work." aria-label="New memory"></textarea>
<div class="row"><span>Never paste secrets: reference them by name or path.</span><button>Remember</button></div></form>`;
  const body = `<main><section>${jot}${filters}${items ? `<ul class="list">${items}</ul>${pager}` : `<p class="empty">No memories match.</p>`}</section>
<aside><h3>View</h3><ul><li><a href="/?${allToggle}">${options.includeSuperseded ? "Current only" : "Include superseded"}</a></li></ul>
${facetList("Kinds", facets.kinds, "kind")}${facetList("Tags", facets.tags, "tag")}${facetList("Sources", facets.sources, "source")}</aside></main>`;
  return layout(options.query ? `“${options.query}”` : "Memories", body, options.query ?? "");
}

export async function memoryPage(store: Memories, id: string): Promise<string> {
  const [m, history] = await Promise.all([store.get(id), store.history(id)]);
  const banner = m.supersededBy
    ? `<div class="banner">Superseded by <a href="/m/${m.supersededBy}">a newer version</a>. This is history, not current.</div>`
    : "";
  const versions = history
    .map((h) => `<li class="${h.id === m.id ? "here" : ""}"><a href="/m/${h.id}">${e(h.title)}</a><div class="meta">${e(h.kind)} · ${time(h.createdAt)}</div></li>`)
    .join("");
  const metadata = Object.keys(m.metadata).length
    ? `<h3>Metadata</h3><pre><code>${e(JSON.stringify(m.metadata, null, 2))}</code></pre>`
    : "";
  const edit =
    m.supersededBy || m.kind === "retraction"
      ? ""
      : `<details class="edit"><summary>Supersede with a new version</summary>
<form method="post" action="/m/${m.id}/supersede">
<label>Title<input type="text" name="title" value="${e(m.title)}" required></label>
<label>Content<textarea name="content" required rows="10">${e(m.content)}</textarea></label>
<label>Kind<input type="text" name="kind" value="${e(m.kind)}" required></label>
<label>Tags, comma separated<input type="text" name="tags" value="${e(m.tags.join(", "))}"></label>
<button>Save new version</button></form></details>
<details class="edit"><summary>Retract</summary>
<form method="post" action="/m/${m.id}/retract"><label>Why is it wrong?<input type="text" name="reason" required></label><button>Retract</button></form></details>`;
  const body = `<main><article>${banner}<h1>${e(m.title)}</h1>${meta(m)}${m.qualifiers ? `<div class="meta">${e(m.qualifiers)}</div>` : ""}<div class="content">${renderMarkdown(m.content)}</div>${edit}</article>
<aside>${history.length > 1 ? `<h3>History</h3><ul class="history">${versions}</ul>` : ""}${metadata}<h3>Id</h3><code>${m.id}</code></aside></main>`;
  return layout(m.title, body);
}

export const errorPage = (status: number, message: string, signedIn = true) =>
  layout(String(status), `<main><section><h1>${status}</h1><p>${e(message)}</p><p><a href="/">Back to memories</a></p></section></main>`, "", signedIn);

export const loginPage = (next: string, error = "") =>
  layout(
    "Log in",
    `<main class="narrow"><h1>OpenBrain</h1><form method="post" action="/login">
<input type="hidden" name="next" value="${e(next)}">
<label>Name<input type="text" name="name" autocomplete="username" autocapitalize="none" required autofocus></label>
<label>Password<input type="password" name="password" autocomplete="current-password" required></label>
${error ? `<p class="error">${e(error)}</p>` : ""}<button>Log in</button></form></main>`,
    "",
    false,
  );

export const setupPage = () =>
  layout(
    "Set a password",
    `<main class="narrow"><h1>Set a dashboard password</h1><p>Dashboard login is not set up. On the server, run:</p>
<pre><code>npm run account -- password &lt;your name&gt;
docker compose up -d app</code></pre></main>`,
    "",
    false,
  );

const fmt = new Intl.NumberFormat("en-US");

function bars(items: Array<{ name: string; count: number; href?: string }>, empty: string): string {
  if (!items.length) return `<p class="empty">${e(empty)}</p>`;
  const max = Math.max(...items.map((i) => i.count));
  return `<div class="bars">${items
    .map((i) => {
      const name = i.href ? `<a href="${i.href}">${e(i.name)}</a>` : e(i.name);
      return `<div class="name" title="${e(i.name)}">${name}</div><div class="track"><div class="bar" style="width:${(i.count / max) * 85}%"></div><span class="n">${fmt.format(i.count)}</span></div>`;
    })
    .join("")}</div>`;
}

// Columns for memories written per week. Native SVG titles give the hover readout without script.
function weeklyChart(weeks: Array<{ week: string; count: number }>): string {
  const w = 380, h = 190, top = 18, bottom = 24, gap = 2;
  const slot = w / weeks.length;
  const colW = Math.min(24, slot - gap);
  const max = Math.max(1, ...weeks.map((x) => x.count));
  const cols = weeks
    .map((x, i) => {
      const cx = i * slot + slot / 2;
      const ch = ((h - top - bottom) * x.count) / max;
      const y = h - bottom - ch;
      const r = Math.min(4, ch);
      const path = x.count
        ? `<path class="col" d="M${cx - colW / 2},${h - bottom} V${y + r} Q${cx - colW / 2},${y} ${cx - colW / 2 + r},${y} H${cx + colW / 2 - r} Q${cx + colW / 2},${y} ${cx + colW / 2},${y + r} V${h - bottom} Z"/>`
        : "";
      const last = i === weeks.length - 1;
      const label = i % 3 === 2 || last ? `<text x="${last ? w : cx}" y="${h - 6}" text-anchor="${last ? "end" : "middle"}">${e(x.week)}</text>` : "";
      const value = x.count ? `<text class="val" x="${cx}" y="${y - 5}" text-anchor="middle">${x.count}</text>` : "";
      return `<g><title>Week of ${e(x.week)}: ${x.count} memories</title><rect x="${i * slot}" y="0" width="${slot}" height="${h}" fill="transparent"/>${path}${value}${label}</g>`;
    })
    .join("");
  return `<div class="chart"><svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Memories written per week">${cols}<line class="axis" x1="0" x2="${w}" y1="${h - bottom}" y2="${h - bottom}"/></svg></div>
<details><summary class="sub">Table</summary><table class="plain">${weeks.map((x) => `<tr><td>${e(x.week)}</td><td class="n">${x.count}</td></tr>`).join("")}</table></details>`;
}

export function metricsPage(m: Metrics): string {
  const t = m.totals;
  const coverage = t.current ? Math.round((100 * t.embedded) / t.current) : 0;
  const tiles = [
    [fmt.format(t.current), "current memories"],
    [fmt.format(t.lastWeek), "written in the last 7 days"],
    [fmt.format(t.superseded), `superseded · ${t.retracted} retracted`],
    [fmt.format(t.toolCalls), `agent tool calls, ${m.days} days`],
    [`${coverage}%`, "searchable by meaning"],
  ]
    .map(([v, label]) => `<div class="tile"><b>${v}</b><span>${label}</span></div>`)
    .join("");

  const table = (rows: string[], empty: string) => (rows.length ? `<table class="plain">${rows.join("")}</table>` : `<p class="empty">${empty}</p>`);

  const body = `<main class="wide"><h1>Metrics</h1><div class="tiles">${tiles}</div>
<div class="grid2">
<section><h2>Memories written per week</h2>${weeklyChart(m.weekly)}</section>
<section><h2>Most used skills</h2><p class="sub">Claude Code skill calls, last ${m.days} days</p>${bars(m.topSkills, "No skill use recorded yet.")}</section>
<section><h2>Claude Code sessions</h2><p class="sub">By project, last ${m.days} days</p>${bars(m.sessions, "No sessions recorded yet.")}</section>
<section><h2>Agent tool calls</h2><p class="sub">OpenBrain tools called by AI, last ${m.days} days</p>${bars(m.toolCalls, "No tool calls yet.")}</section>
<section><h2>Where memories come from</h2>${bars(m.bySource.map((s) => ({ ...s, href: `/?source=${encodeURIComponent(s.name)}` })), "No memories yet.")}</section>
<section><h2>Kinds</h2>${bars(m.byKind.map((s) => ({ ...s, href: `/?kind=${encodeURIComponent(s.name)}` })), "No memories yet.")}</section>
<section><h2>Most recalled</h2><p class="sub">Memories AI pulled up most, last ${m.days} days</p>${table(
    m.mostRecalled.map((r) => `<tr><td><a href="/m/${r.id}">${e(r.title)}</a></td><td class="n">${r.count}</td></tr>`),
    "Nothing recalled yet.",
  )}</section>
<section><h2>Top searches</h2>${table(
    m.topQueries.map((r) => `<tr><td>${e(r.query)}</td><td class="n">${r.count}</td></tr>`),
    "No searches yet.",
  )}</section>
<section><h2>Never recalled</h2><p class="sub">Oldest memories no AI has used: review, supersede or retract</p>${table(
    m.neverRecalled.map((r) => `<tr><td><a href="/m/${r.id}">${e(r.title)}</a></td><td class="n">${when.format(r.createdAt).split(",")[0]}</td></tr>`),
    "Every memory has been used.",
  )}</section>
</div></main>`;
  return layout("Metrics", body);
}
