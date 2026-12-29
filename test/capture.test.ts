import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJot } from "../src/capture.ts";

test("a plain jot becomes a note titled by its first line", () => {
  assert.deepEqual(parseJot("Buy a UPS for the NAS\nThe old one beeps."), {
    title: "Buy a UPS for the NAS",
    content: "Buy a UPS for the NAS\nThe old one beeps.",
    kind: "note",
    tags: [],
  });
});

test("a leading kind: prefix sets the kind and is dropped from the title", () => {
  const jot = parseJot("decision: backups go to Keybase until the NAS is set up");
  assert.equal(jot.kind, "decision");
  assert.equal(jot.title, "Backups go to Keybase until the NAS is set up");
  assert.equal(jot.content, "Backups go to Keybase until the NAS is set up");
});

test("unknown prefixes are left alone", () => {
  const jot = parseJot("TODO: call the vet");
  assert.equal(jot.kind, "note");
  assert.equal(jot.title, "TODO: call the vet");
});

test("hashtags become tags", () => {
  assert.deepEqual(parseJot("New #K8s node arrives friday #homelab, not #1").tags, ["k8s", "homelab"]);
});

test("long first lines are shortened at a word boundary", () => {
  const title = parseJot("word ".repeat(50)).title;
  assert.ok(title.length <= 121);
  assert.ok(title.endsWith("…"));
});

test("markdown markers are stripped from the title", () => {
  assert.equal(parseJot("## **Atlas** `GPU` notes").title, "Atlas GPU notes");
});
