// Imports Claude Code memory files (~/.claude/projects/*/memory/*.md) through the OpenBrain API.
// Safe to re-run: unchanged files are skipped, changed files supersede their earlier import.
//
//   OPENBRAIN_URL=http://localhost:8787 node --env-file=.env scripts/import-claude-memories.ts
//
// CODE_DIR is the folder your projects are in (default ~/Documents/code).

import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { shorten } from "../src/capture.ts";

type NewMemory = {
  title: string;
  content: string;
  kind: string;
  tags: string[];
  source: string;
  metadata: Record<string, string>;
};

const SOURCE = "import:claude-code";
const KINDS: Record<string, string> = { user: "person", feedback: "feedback", project: "project", reference: "reference" };
// Claude Code names a project folder after its path, every character outside A-Z, a-z and 0-9 turned into a dash.
// Memories of the project at CODE_DIR itself are tagged "code"; those of a project inside it, by its name.
export const HOME_PROJECT = (process.env.CODE_DIR || join(homedir(), "Documents", "code")).replace(/[^A-Za-z0-9]/g, "-");

function unquote(raw: string): string {
  const v = raw.trim();
  if (/^".*"$/.test(v)) return v.slice(1, -1).replace(/\\(["\\])/g, "$1");
  if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

function frontmatter(text: string): { fields: Record<string, string>; body: string } {
  const match = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { fields: {}, body: text };
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const kv = line.match(/^\s*([A-Za-z_]+):\s*(.*)$/);
    if (kv && kv[2]!.trim()) fields[kv[1]!] = unquote(kv[2]!);
  }
  return { fields, body: match[2]!.trim() };
}

// relativePath is "<project dir>/memory/<file>.md", relative to ~/.claude/projects.
export function parseMemoryFile(text: string, relativePath: string): NewMemory {
  const { fields, body } = frontmatter(text);
  const project = relativePath.split("/")[0]!;
  const metadata: Record<string, string> = { name: fields.name ?? "", file: `~/.claude/projects/${relativePath}` };
  if (fields.modified) metadata.modified = fields.modified;
  if (fields.originSessionId) metadata.originSessionId = fields.originSessionId;
  return {
    title: shorten(fields.description || fields.name || relativePath, 200),
    content: body,
    kind: KINDS[fields.type ?? ""] ?? "note",
    tags: ["claude-code", project === HOME_PROJECT ? "code" : project.replace(`${HOME_PROJECT}-`, "")],
    source: SOURCE,
    metadata,
  };
}

async function main() {
  const base = process.env.OPENBRAIN_URL ?? "http://localhost:8787";
  const headers = { authorization: `Bearer ${process.env.OPENBRAIN_TOKEN}`, "content-type": "application/json" };
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(base + path, { ...init, headers });
    return { status: res.status, body: (await res.json()) as any };
  };

  // Current versions of earlier imports, by file.
  const existing = new Map<string, any>();
  for (let offset = 0; ; offset += 200) {
    const { body } = await call(`/api/memories?source=${encodeURIComponent(SOURCE)}&limit=200&offset=${offset}`);
    for (const m of body) existing.set(m.metadata.file, m);
    if (body.length < 200) break;
  }

  const root = join(homedir(), ".claude/projects");
  const counts = { created: 0, superseded: 0, unchanged: 0, rejected: 0 };
  for (const project of await readdir(root)) {
    const files = await readdir(join(root, project, "memory")).catch(() => []);
    for (const file of files.filter((f) => f.endsWith(".md") && f !== "MEMORY.md")) {
      const relativePath = `${project}/memory/${file}`;
      const memory = parseMemoryFile(await readFile(join(root, relativePath), "utf8"), relativePath);
      const prior = existing.get(memory.metadata.file!);
      if (prior && prior.title === memory.title && prior.content === memory.content && prior.kind === memory.kind) {
        counts.unchanged++;
        continue;
      }
      const res = prior
        ? await call(`/api/memories/${prior.id}/supersede`, { method: "POST", body: JSON.stringify(memory) })
        : await call("/api/memories", { method: "POST", body: JSON.stringify(memory) });
      if (res.status === 201) counts[prior ? "superseded" : "created"]++;
      else {
        counts.rejected++;
        console.error(`rejected ${relativePath} (${res.status}): ${res.body.error}`);
      }
    }
  }
  console.log(counts);
}

if (import.meta.main) await main();
