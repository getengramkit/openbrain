// A web page's main text as Markdown, for a linked documentation site: headings, paragraphs, lists, tables and code.
import { parseDocument } from "htmlparser2";
import type { AnyNode, Element } from "domhandler";

const SKIPPED = new Set(["script", "style", "noscript", "template", "svg", "nav", "header", "footer", "aside", "form", "button", "iframe", "head", "title", "dialog"]);
const BLOCKS = new Set(["p", "div", "section", "article", "main", "ul", "ol", "dl", "dt", "dd", "table", "blockquote", "figure", "figcaption", "details", "summary", "hr", "address"]);

const isElement = (n: AnyNode): n is Element => "attribs" in n;
const childrenOf = (n: AnyNode): AnyNode[] => ("children" in n ? n.children : []);

// Puts a node's children on a list that is read from its end, first child last. One at a time, since a call takes only so
// many arguments and a page can hold more.
function pushChildren(left: (AnyNode | (() => void))[], n: AnyNode): void {
  const children = childrenOf(n);
  for (let i = children.length - 1; i >= 0; i--) left.push(children[i]!);
}

// Walked with a list and not by recursion: a page can nest its tags far deeper than the call stack goes.
function* elements(root: AnyNode): Generator<Element> {
  const left = [root];
  while (left.length) {
    const n = left.pop()!;
    if (isElement(n)) yield n;
    pushChildren(left, n);
  }
}

function plain(root: AnyNode, skip: (e: Element) => boolean = () => false): string {
  let text = "";
  const left = [root];
  while (left.length) {
    const n = left.pop()!;
    if (isElement(n) && skip(n)) continue;
    if (n.type === "text") text += n.data;
    else if (isElement(n) && n.name === "br") text += "\n";
    pushChildren(left, n);
  }
  return text;
}

// A header inside the page's own part (its main or article) holds its title; anywhere else it is the site's.
const hidden = (e: Element, ownPart: boolean) => (SKIPPED.has(e.name) && !(ownPart && e.name === "header")) || "hidden" in e.attribs || e.attribs["aria-hidden"] === "true" || e.attribs.role === "navigation";

// The link to itself that a documentation generator puts in a heading, or beside it ("Section titled …").
const anchor = (e: Element) => e.name === "a" && !!e.attribs.href?.startsWith("#") && /\b(anchor|anchor-link|header-anchor|headerlink|hash-link|permalink)\b/.test(e.attribs.class ?? "");
// In a heading, one that is only a mark is that link too, whatever its class.
const mark = (e: Element) => {
  const [only, more] = e.children;
  return e.name === "a" && !more && only?.type === "text" && /^[#¶§\u200b\s]{1,9}$/.test(only.data);
};

/** The page's title, its text as Markdown and the addresses it links to, as written. */
export function readHtml(html: string): { markdown: string; links: string[] } {
  const document = parseDocument(html);
  const links: string[] = [];
  let title = "", main: Element | undefined, articles: Element[] = [], body: Element | undefined;
  for (const e of elements(document)) {
    if (e.name === "a" && e.attribs.href) links.push(e.attribs.href);
    else if (e.name === "title" && !title) title = plain(e).replace(/\s+/g, " ").trim();
    else if (e.name === "main" || e.attribs.role === "main") main ??= e;
    else if (e.name === "article") articles.push(e);
    else if (e.name === "body") body ??= e;
  }
  // Beside a page's one article, its main can hold a list of the page's headings.
  const [article] = articles, titled = articles.length === 1 && [...elements(article!)].some((e) => e.name === "h1");
  const own = titled ? article : main ?? article;
  const text = markdownOf(own ?? body ?? document, own !== undefined);
  return { markdown: title && text && !/^#{1,6} /m.test(text) ? `# ${title}\n\n${text}` : text, links };
}

// Every step costs what the text it adds costs, never what is already written: a page can be megabytes of small parts.
function markdownOf(root: AnyNode, ownPart: boolean): string {
  // Only the end of what is written is looked at or changed, so the rest is set aside.
  let written = "", out = "";
  const block = () => { out = out.trimEnd(); if (out) out += "\n\n"; };
  // A list's or table's first line keeps the blank line before it; each line after goes right under the last.
  let opened = false;
  const line = () => {
    if (!opened) { out = out.trimEnd(); if (out) out += "\n"; }
    opened = false;
  };
  // What is still to be written, last first: a node, or text to put after the ones before it.
  const left: (AnyNode | (() => void))[] = [root];
  while (left.length) {
    if (out.length > 10_000) { written += out.slice(0, -100); out = out.slice(-100); }
    const n = left.pop()!;
    if (typeof n === "function") { n(); continue; }
    if (n.type === "text") {
      const text = n.data.replace(/\s+/g, " ");
      out += /(^|\s)$/.test(out) ? text.trimStart() : text;
      continue;
    }
    if (!isElement(n)) { pushChildren(left, n); continue; }
    if (n !== root && (hidden(n, ownPart) || anchor(n))) continue;
    if (/^h[1-6]$/.test(n.name)) {
      // One whose words are all in that link keeps them.
      const heading = (plain(n, (e) => anchor(e) || mark(e)).trim() || plain(n)).replace(/\s+/g, " ").replaceAll("\u200b", "").trim();
      if (heading) { block(); out += `${"#".repeat(Number(n.name[1]))} ${heading}\n\n`; }
    } else if (n.name === "pre") {
      const code = plain(n).replace(/^\n+/, "").trimEnd();
      const fence = "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));
      if (code) { block(); out += `${fence}\n${code}\n${fence}\n\n`; }
    } else if (n.name === "code") {
      const code = plain(n).replace(/\s+/g, " ").trim();
      if (code) out += `\`${code}\``;
    } else if (n.name === "br") {
      out = `${out.trimEnd()}\n`;
    } else if (n.name === "li") {
      line();
      out += "- ";
      pushChildren(left, n);
    } else if (n.name === "tr") {
      line();
      pushChildren(left, n);
    } else if (n.name === "td" || n.name === "th") {
      left.push(() => { out = `${out.trimEnd()} | `; });
      pushChildren(left, n);
    } else if (BLOCKS.has(n.name)) {
      // A list item's own first block stays on its line.
      if (!/(^|\n)- $/.test(out)) { block(); opened = n.name === "ul" || n.name === "ol" || n.name === "table"; }
      left.push(block);
      pushChildren(left, n);
    } else {
      pushChildren(left, n);
    }
  }
  return (written + out).split("\n").map((l) => l.trimEnd()).map((l) => (l.endsWith(" |") ? l.slice(0, -2).trimEnd() : l)).join("\n").trim();
}
