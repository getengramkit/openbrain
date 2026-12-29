import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { embedWhenNew } from "../src/embeddings.ts";

// A stand-in for MemoryFeed: tests announce new memories with emit().
const fakeFeed = () => {
  const fns = new Set<() => void>();
  return { subscribe: (fn: () => void) => (fns.add(fn), () => fns.delete(fn)), emit: () => fns.forEach((f) => f()), get size() { return fns.size; } };
};

test("embedWhenNew embeds at start and after each new memory, and does not poll in between", async () => {
  const feed = fakeFeed();
  let runs = 0;
  const since: (Date | undefined)[] = [];
  const stop = embedWhenNew(feed, async (s) => { runs++; since.push(s); }, { retryMs: 20, sweepMs: 10_000 });
  try {
    await sleep(60);
    assert.equal(runs, 1, "one pass at start, none while nothing is new");
    feed.emit();
    await sleep(10);
    assert.equal(runs, 2);
    assert.equal(since[0], undefined, "the first pass looks at every memory");
    assert.ok(since[1]! <= new Date(Date.now() - 59_000), "a pass for a new memory looks back to a minute before the last pass");
  } finally {
    stop();
  }
  assert.equal(feed.size, 0);
  feed.emit();
  await sleep(10);
  assert.equal(runs, 2, "nothing runs after stop");
});

test("embedWhenNew runs once more for memories that arrive during a pass, and retries a pass that fails", async () => {
  const feed = fakeFeed();
  const runs: string[] = [];
  let fail = true;
  let release: () => void = () => {};
  const stop = embedWhenNew(feed, async () => {
    runs.push(fail ? "fail" : "ok");
    if (fail) { fail = false; throw new Error("embedder down"); }
    if (runs.length === 2) await new Promise<void>((r) => (release = r));
  }, { retryMs: 20, sweepMs: 10_000, warn: () => {} });
  try {
    await sleep(40);
    assert.deepEqual(runs, ["fail", "ok"], "the failed pass is retried after retryMs");
    feed.emit();
    feed.emit();
    release();
    await sleep(10);
    assert.deepEqual(runs, ["fail", "ok", "ok"], "memories announced during a pass get one more pass, not one each");
  } finally {
    release();
    stop();
  }
});
