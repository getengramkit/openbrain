import { test } from "node:test";
import assert from "node:assert/strict";
import { usageEvents } from "../scripts/ingest-claude-usage.ts";

const line = (o: object) => JSON.stringify(o);
const assistant = (timestamp: string, content: object[], over: object = {}) =>
  line({ type: "assistant", sessionId: "s1", cwd: "/srv/code/openbrain", timestamp, message: { model: "claude-opus-5-5", content }, ...over });

test("extracts skill calls and one session per transcript", () => {
  const lines = [
    line({ type: "user", sessionId: "s1", timestamp: "2026-11-26T10:00:00Z" }),
    assistant("2026-11-26T10:00:05Z", [{ type: "text", text: "hi" }]),
    assistant("2026-11-26T10:01:00Z", [{ type: "tool_use", id: "toolu_1", name: "Skill", input: { skill: "dataviz" } }]),
    assistant("2026-11-26T10:02:00Z", [{ type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "ls" } }]),
    "not json",
  ];
  assert.deepEqual(usageEvents(lines), [
    {
      kind: "session",
      name: "openbrain",
      source: "claude-code",
      key: "session:s1",
      occurredAt: "2026-11-26T10:00:05Z",
      detail: { model: "claude-opus-5-5" },
    },
    {
      kind: "skill",
      name: "dataviz",
      source: "claude-code",
      key: "skill:toolu_1",
      occurredAt: "2026-11-26T10:01:00Z",
      detail: { project: "openbrain", session: "s1" },
    },
  ]);
});

test("a transcript with no assistant turns yields nothing", () => {
  assert.deepEqual(usageEvents([line({ type: "user", sessionId: "s2" })]), []);
});

test("a session started at the filesystem root is named /", () => {
  const [session] = usageEvents([assistant("2026-11-26T10:00:05Z", [], { cwd: "/" })]);
  assert.equal(session.name, "/");
});
