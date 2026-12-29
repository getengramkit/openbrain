// Sends Claude Code usage (sessions and skill calls) from local transcripts to OpenBrain's metrics.
// Safe to re-run: each event has a key, and keys already recorded are ignored.
// Run it on every machine that runs Claude Code:
//   OPENBRAIN_URL=http://localhost:8787 node --env-file=.env scripts/ingest-claude-usage.ts

import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

type UsageEvent = { kind: string; name: string; source: string; key: string; occurredAt?: string; detail: Record<string, unknown> };

// Only project folder names leave the machine, never full paths or message content.
export function usageEvents(lines: string[]): UsageEvent[] {
  const events: UsageEvent[] = [];
  let session: UsageEvent | undefined;
  for (const text of lines) {
    let d: any;
    try {
      d = JSON.parse(text);
    } catch {
      continue;
    }
    if (d.type !== "assistant" || !d.sessionId) continue;
    const project = d.cwd ? basename(d.cwd) || d.cwd : "unknown";
    if (!session) {
      session = {
        kind: "session",
        name: project,
        source: "claude-code",
        key: `session:${d.sessionId}`,
        occurredAt: d.timestamp,
        detail: { model: d.message?.model },
      };
      events.push(session);
    }
    for (const part of d.message?.content ?? []) {
      if (part?.type === "tool_use" && part.name === "Skill" && part.input?.skill) {
        events.push({
          kind: "skill",
          name: part.input.skill,
          source: "claude-code",
          key: `skill:${part.id}`,
          occurredAt: d.timestamp,
          detail: { project, session: d.sessionId },
        });
      }
    }
  }
  return events;
}

async function main() {
  const base = process.env.OPENBRAIN_URL ?? "http://localhost:8787";
  const root = join(homedir(), ".claude/projects");
  const events: UsageEvent[] = [];
  for (const project of await readdir(root)) {
    const files = await readdir(join(root, project)).catch(() => []);
    for (const file of files.filter((f) => f.endsWith(".jsonl"))) {
      events.push(...usageEvents((await readFile(join(root, project, file), "utf8")).split("\n")));
    }
  }
  let recorded = 0;
  for (let i = 0; i < events.length; i += 500) {
    const res = await fetch(`${base}/api/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.OPENBRAIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(events.slice(i, i + 500)),
    });
    const body = (await res.json()) as { recorded?: number; error?: string };
    if (!res.ok) throw new Error(`OpenBrain refused events (${res.status}): ${body.error}`);
    recorded += body.recorded ?? 0;
  }
  console.log(`${events.length} usage events found, ${recorded} new`);
}

if (import.meta.main) await main();
