import { test } from "node:test";
import assert from "node:assert/strict";
import { HOME_PROJECT, parseMemoryFile } from "../scripts/import-claude-memories.ts";

const file = `---
name: homelab-ha-k3s
description: "Home Assistant runs in a self-hosted k3s cluster, not HA OS — no Supervisor, no add-ons"
metadata:
  node_type: memory
  type: project
  originSessionId: edf7b4bc-410c-4d88-a79b-10b5c589ce9e
  modified: 2026-08-16T04:22:29.793Z
---

Alice runs **Home Assistant in a k3s cluster**.

**Why:** stated directly.
`;

test("parses a Claude Code memory file into a new memory", () => {
  const m = parseMemoryFile(file, `${HOME_PROJECT}-garden/memory/homelab-ha-k3s.md`);
  assert.deepEqual(m, {
    title: "Home Assistant runs in a self-hosted k3s cluster, not HA OS — no Supervisor, no add-ons",
    content: "Alice runs **Home Assistant in a k3s cluster**.\n\n**Why:** stated directly.",
    kind: "project",
    tags: ["claude-code", "garden"],
    source: "import:claude-code",
    metadata: {
      name: "homelab-ha-k3s",
      file: `~/.claude/projects/${HOME_PROJECT}-garden/memory/homelab-ha-k3s.md`,
      modified: "2026-08-16T04:22:29.793Z",
      originSessionId: "edf7b4bc-410c-4d88-a79b-10b5c589ce9e",
    },
  });
});

test("maps the user type to person, tags the home project as code, and shortens long titles", () => {
  const long = "word ".repeat(60).trim();
  const m = parseMemoryFile(`---\nname: x\ndescription: ${long}\nmetadata:\n  type: user\n---\nbody`, `${HOME_PROJECT}/memory/x.md`);
  assert.equal(m.kind, "person");
  assert.deepEqual(m.tags, ["claude-code", "code"]);
  assert.ok(m.title.length <= 200);
  assert.ok(m.title.endsWith("…"));
});

test("falls back to the name when there is no description, and to note when there is no type", () => {
  const m = parseMemoryFile(`---\nname: plain\n---\nbody`, `${HOME_PROJECT}/memory/plain.md`);
  assert.equal(m.title, "plain");
  assert.equal(m.kind, "note");
});

test("unescapes quotes inside double-quoted values", () => {
  const m = parseMemoryFile(`---\nname: q\ndescription: "he calls it \\"private\\""\n---\nbody`, `${HOME_PROJECT}/memory/q.md`);
  assert.equal(m.title, 'he calls it "private"');
});
