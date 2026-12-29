import { test } from "node:test";
import assert from "node:assert/strict";
import { qualifiers } from "../src/trust.ts";

const on = (m: object) => qualifiers(m, "2026-12-27");

test("qualifiers says, on one line, what a reader must weigh before relying on a memory", () => {
  assert.equal(on({}), undefined);
  assert.equal(on({ basis: "inferred", confidence: "low" }), "inferred, low confidence");
  assert.equal(on({ outcome: { status: "failed", attempts: 3 } }), "failed after 3 tries");
  assert.equal(on({ outcome: { status: "done_unchecked" } }), "done but unchecked");
  assert.equal(on({ outcome: { status: "verified", attempts: 1 } }), "verified");
  assert.equal(on({ scope: "this deploy", effectiveTo: "2026-12-20" }), "only for: this deploy; ended 2026-12-20");
  assert.equal(on({ effectiveFrom: "2027-01-01", effectiveTo: "2027-02-01" }), "from 2027-01-01; until 2027-02-01");
  assert.equal(on({ reopenWhen: "the disk is replaced" }), "revisit when: the disk is replaced");
});

test("a recheck date shows only once it has come", () => {
  assert.equal(on({ recheckOn: "2026-12-28" }), undefined);
  assert.equal(on({ recheckOn: "never" }), undefined);
  assert.equal(on({ recheckOn: "2026-12-27" }), "recheck due since 2026-12-27");
});

test("a long or multi-line scope stays short and on one line", () => {
  const text = on({ scope: `one\ntwo ${"x".repeat(300)}` })!;
  assert.ok(text.length < 120 && !text.includes("\n") && text.endsWith("…"), text);
});
