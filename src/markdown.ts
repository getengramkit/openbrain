// A small Markdown subset for reading memories. Input is escaped before any markup is added,
// so raw HTML written into a memory is always shown as text.

// The start of a memory's text, flattened to one line, for lists.
export const snippet = (s: string) => {
  const flat = s.replace(/[`*#>\[\]]/g, "").replace(/\s+/g, " ").trim();
  return flat.length > 240 ? flat.slice(0, 240) + "…" : flat;
};

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function inline(text: string): string {
  return text
    .split(/(`[^`]+`)/)
    .map((part) => {
      if (/^`[^`]+`$/.test(part)) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      return escapeHtml(part)
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\[\[([^\]]+)\]\]/g, "<em>$1</em>")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" rel="noreferrer">$1</a>');
    })
    .join("");
}

const BLOCK_START = /^(```|#{1,6}\s|\s*[-*]\s+|\s*\d+\.\s+|>\s?)/;

export function renderMarkdown(src: string): string {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  const take = (test: (l: string) => boolean) => {
    const block: string[] = [];
    while (i < lines.length && test(lines[i]!)) block.push(lines[i++]!);
    return block;
  };

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.startsWith("```")) {
      i++;
      const code = take((l) => !l.startsWith("```"));
      i++;
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
    } else if (/^#{1,6}\s/.test(line)) {
      const level = Math.min(line.match(/^#+/)![0].length + 1, 6);
      out.push(`<h${level}>${inline(line.replace(/^#+\s+/, ""))}</h${level}>`);
      i++;
    } else if (/^\s*[-*]\s+/.test(line)) {
      const items = take((l) => /^\s*[-*]\s+/.test(l) || /^\s{2,}\S/.test(l));
      out.push(listHtml("ul", items, /^\s*[-*]\s+/));
    } else if (/^\s*\d+\.\s+/.test(line)) {
      const items = take((l) => /^\s*\d+\.\s+/.test(l) || /^\s{2,}\S/.test(l));
      out.push(listHtml("ol", items, /^\s*\d+\.\s+/));
    } else if (/^>\s?/.test(line)) {
      const quote = take((l) => /^>\s?/.test(l)).map((l) => l.replace(/^>\s?/, ""));
      out.push(`<blockquote>${renderMarkdown(quote.join("\n"))}</blockquote>`);
    } else if (line.trim() === "") {
      i++;
    } else {
      const para = take((l) => l.trim() !== "" && !BLOCK_START.test(l));
      out.push(`<p>${inline(para.join(" "))}</p>`);
    }
  }
  return out.join("\n");
}

// Continuation lines (indented, no marker) belong to the item above them.
function listHtml(tag: "ul" | "ol", lines: string[], marker: RegExp): string {
  const items: string[] = [];
  for (const l of lines) {
    if (marker.test(l)) items.push(l.replace(marker, ""));
    else items[items.length - 1] += " " + l.trim();
  }
  return `<${tag}>${items.map((it) => `<li>${inline(it)}</li>`).join("")}</${tag}>`;
}
