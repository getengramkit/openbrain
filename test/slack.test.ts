import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { answerSlackMessage, handleSlackMessage, slackToText } from "../src/slack.ts";
import { poolOpen } from "../src/accounts.ts";
import { Memories } from "../src/memory.ts";
import { Events } from "../src/events.ts";
import { withTx, appUrl, fake } from "./helpers.ts";

const publicUrl = "https://atlas.example.ts.net";
const msg = (text: string, over: Record<string, unknown> = {}) => ({ channel: "C1", ts: "1700000000.000100", user: "U1", text, ...over });

const withSlack = (fn: (deps: { store: Memories; events: Events; publicUrl: string; channel?: string }) => Promise<void>) =>
  withTx(appUrl, (db) => fn({ store: new Memories(db), events: new Events(db), publicUrl }));

test("Slack markup becomes plain text", () => {
  assert.equal(
    slackToText("See <https://example.com|the docs> and <https://x.dev>, ask <@U123> in <#C9|homelab> &amp; &lt;b&gt;"),
    "See the docs (https://example.com) and https://x.dev, ask @U123 in #homelab & <b>",
  );
});

test("a message is captured as a memory and answered with a link", () =>
  withSlack(async (deps) => {
    const reply = await handleSlackMessage(msg("idea: label the rack cables #homelab"), deps);
    const [m] = await deps.store.search({ source: "slack" });
    assert.ok(m);
    assert.equal(m.kind, "idea");
    assert.deepEqual(m.tags, ["homelab"]);
    assert.deepEqual(m.metadata, { slack: { channel: "C1", ts: "1700000000.000100", user: "U1" } });
    assert.equal(reply, `Saved as idea: <${publicUrl}/m/${m.id}|Label the rack cables #homelab>`);
  }));

test("a message starting with ? searches instead", () =>
  withSlack(async (deps) => {
    const m = await deps.store.remember({ title: "UPS for the NAS", content: "Buy one", kind: "note", source: "test" });
    const reply = await handleSlackMessage(msg("? UPS"), deps);
    assert.equal(reply, `• <${publicUrl}/m/${m.id}|UPS for the NAS>`);
    assert.equal(await handleSlackMessage(msg("?nothing matches this"), deps), "Nothing found.");
    assert.deepEqual(await deps.store.search({ source: "slack" }), []);
  }));

test("a refused message is answered with the reason, though its transaction is rolled back", async () => {
  const pool = new pg.Pool({ connectionString: appUrl, max: 1 });
  try {
    const to = { open: poolOpen(pool), accountId: 1, publicUrl };
    const secret = await answerSlackMessage(msg(`token ${fake.githubToken()}`), to);
    assert.match(secret!, /^Not saved/);
    assert.match(secret!, /delete your Slack message/i);
    // A space only the database knows this person can't write to.
    const elsewhere: typeof to.open = (viewer, fn, token) => to.open(viewer, async (db) => {
      await db.query("select set_config('openbrain.viewer', '0', true)");
      return fn(db);
    }, token);
    assert.match((await answerSlackMessage(msg("household: buy milk"), { ...to, open: elsewhere }))!, /^Not saved: space/);
    assert.deepEqual(await to.open(1, (db) => new Memories(db).search({ source: "slack" })), []);
  } finally {
    await pool.end();
  }
});

test("bot messages, edits, thread replies and other channels are ignored", () =>
  withSlack(async (deps) => {
    const only = { ...deps, channel: "C1" };
    assert.equal(await handleSlackMessage(msg("x", { bot_id: "B1" }), only), null);
    assert.equal(await handleSlackMessage(msg("x", { subtype: "message_changed" }), only), null);
    assert.equal(await handleSlackMessage(msg("x", { thread_ts: "1699999999.000001" }), only), null);
    assert.equal(await handleSlackMessage(msg("x", { channel: "C2" }), only), null);
    assert.equal(await handleSlackMessage(msg("   "), only), null);
    assert.notEqual(await handleSlackMessage(msg("direct message", { channel: "D7", channel_type: "im" }), only), null);
  }));

test("titles with Slack link characters are escaped", () =>
  withSlack(async (deps) => {
    const reply = await handleSlackMessage(msg("a < b | c > d"), deps);
    assert.match(reply!, /\|a &lt; b ∣ c &gt; d>$/);
  }));
