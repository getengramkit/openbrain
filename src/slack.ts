// Slack capture over Socket Mode: the server dials out to Slack, so it needs no public URL.
// Post in the capture channel (or DM the bot) to jot a memory; start with "?" to search.
import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import { InvalidMemory, Memories, SecretDetected, type StoreOptions } from "./memory.ts";
import { Events } from "./events.ts";
import type { Open } from "./accounts.ts";
import { parseJot } from "./capture.ts";
import { logError } from "./log.ts";

export type SlackMessage = {
  channel: string;
  ts: string;
  text?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  thread_ts?: string;
  channel_type?: string;
};

type Deps = { store: Memories; events: Events; publicUrl: string; channel?: string };

export const slackToText = (text: string) =>
  text
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:\/\/[^>]+)>/g, "$1")
    .replace(/<@([A-Z0-9]+)>/g, "@$1")
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

// Text inside a Slack <url|label> link: escape its control characters, and swap "|" for a look-alike.
const label = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\|/g, "∣");

// Returns the reply to post in the message's thread, or null when the message is not for us.
export async function handleSlackMessage(msg: SlackMessage, deps: Deps): Promise<string | null> {
  if (msg.bot_id || msg.subtype) return null;
  if (msg.thread_ts && msg.thread_ts !== msg.ts) return null;
  if (deps.channel && msg.channel !== deps.channel && msg.channel_type !== "im") return null;
  const text = slackToText(msg.text ?? "").trim();
  if (!text) return null;
  const link = (id: string, title: string) => `<${deps.publicUrl}/m/${id}|${label(title)}>`;

  if (text.startsWith("?")) {
    const query = text.slice(1).trim();
    const found = await deps.store.search({ query, limit: 5 });
    await deps.events
      .record({ kind: "tool_call", name: "search_memories", source: "slack", detail: { query, ids: found.map((m) => m.id) } })
      .catch((e) => logError("slack search not recorded", e));
    return found.length ? found.map((m) => `• ${link(m.id, m.title)}`).join("\n") : "Nothing found.";
  }

  const jot = parseJot(text);
  const m = await deps.store.remember({
    ...jot,
    source: "slack",
    metadata: { slack: { channel: msg.channel, ts: msg.ts, user: msg.user } },
  });
  return `Saved as ${m.kind}: ${link(m.id, m.title)}`;
}

// Captures land in one account's space (SLACK_ACCOUNT); each message gets stores scoped to it.
type SlackOptions = { open: Open; accountId: number; storeOptions?: StoreOptions; publicUrl: string; channel?: string };

// Handles a message in a transaction of its own. A refusal ends that transaction, so it becomes a reply out here.
export async function answerSlackMessage(msg: SlackMessage, { open, accountId, storeOptions, ...rest }: SlackOptions): Promise<string | null> {
  try {
    return await open(accountId, (db) => handleSlackMessage(msg, { ...rest, store: new Memories(db, storeOptions), events: new Events(db) }));
  } catch (e) {
    if (e instanceof SecretDetected) {
      return `Not saved: ${e.message} Delete your Slack message too, and rotate the secret if it is real.`;
    }
    if (e instanceof InvalidMemory) return `Not saved: ${e.message}`;
    throw e;
  }
}

export async function startSlack(appToken: string, botToken: string, options: SlackOptions) {
  const socket = new SocketModeClient({ appToken });
  const web = new WebClient(botToken);
  socket.on("message", async ({ event, ack }: { event: SlackMessage; ack: () => Promise<void> }) => {
    await ack();
    try {
      const reply = await answerSlackMessage(event, options);
      if (reply) await web.chat.postMessage({ channel: event.channel, thread_ts: event.ts, text: reply, unfurl_links: false });
    } catch (e) {
      logError("slack capture failed", e);
      await web.chat
        .postMessage({ channel: event.channel, thread_ts: event.ts, text: "Not saved: OpenBrain hit an error. Check the server logs." })
        .catch(() => {});
    }
  });
  await socket.start();
  console.log("slack capture connected");
}
