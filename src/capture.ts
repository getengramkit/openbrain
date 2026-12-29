// Turns a quick human note (from Slack or the dashboard) into memory fields. No model involved:
// the first line is the title, a leading "decision:" style prefix is the kind, #hashtags are tags,
// and a leading "household:" keeps it in the household's space instead of the writer's.

const JOT_KINDS = ["fact", "preference", "decision", "event", "person", "project", "reference", "feedback", "idea", "note"];

export function shorten(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.lastIndexOf(" ", max - 1);
  return s.slice(0, cut > 0 ? cut : max - 1) + "…";
}

export function parseJot(text: string): { title: string; content: string; kind: string; tags: string[]; space?: string } {
  let content = text.trim();
  const household = content.match(/^household\s*:\s*/i);
  if (household) content = content.slice(household[0].length);
  let kind = "note";
  const prefix = content.match(new RegExp(`^(${JOT_KINDS.join("|")})\\s*:\\s*`, "i"));
  if (prefix) {
    kind = prefix[1]!.toLowerCase();
    content = content.slice(prefix[0].length);
    content = content.charAt(0).toUpperCase() + content.slice(1);
  }

  const tags = [...new Set([...content.matchAll(/(?:^|\s)#([a-z][a-z0-9_-]{0,49})/gi)].map((m) => m[1]!.toLowerCase()))];

  const firstLine = content.split("\n").find((l) => l.trim()) ?? content;
  const title = shorten(
    firstLine
      .replace(/^\s*(#+|>|[-*])\s*/, "")
      .replace(/[*`]/g, "")
      .replace(/\s+/g, " ")
      .trim(),
    120,
  );

  return { title, content, kind, tags, ...(household ? { space: "household" } : {}) };
}
