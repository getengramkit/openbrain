import pg from "pg";
import { errorText } from "./log.ts";

// What a new memory announces on the memory_created channel (see db/migrations/*_memory_notify.sql).
export type MemoryEvent = { id: string; kind: string; space: string; tags: string[]; title: string };

type Options = {
  // Wait before listening again after the connection drops: starts at minDelayMs, doubles up to maxDelayMs.
  minDelayMs?: number;
  maxDelayMs?: number;
  warn?: (message: string) => void;
};

const CHANNEL = "memory_created";

// Listens for new memories on one dedicated connection (not the pool: a listener holds its connection for
// good) and passes each to its subscribers. Every subscriber decides for itself whether it may see the memory.
export class MemoryFeed {
  // Each subscriber, with what tells it the feed has stopped.
  private subscribed = new Map<(e: MemoryEvent) => void, () => void>();
  private client: pg.Client | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private failures = 0;
  private connectionString: string;
  private minDelayMs: number;
  private maxDelayMs: number;
  private warn: (message: string) => void;

  constructor(connectionString: string, { minDelayMs = 500, maxDelayMs = 30_000, warn = console.warn }: Options = {}) {
    this.connectionString = connectionString;
    this.minDelayMs = minDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.warn = warn;
  }

  get subscribers() {
    return this.subscribed.size;
  }

  subscribe(fn: (e: MemoryEvent) => void, stopped: () => void = () => {}): () => void {
    this.subscribed.set(fn, stopped);
    return () => void this.subscribed.delete(fn);
  }

  // Resolves once listening; keeps retrying until then.
  start(): Promise<void> {
    this.stopped = false;
    return new Promise((resolve) => this.listen(resolve));
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const stopped of this.subscribed.values()) stopped();
    const client = this.client;
    this.client = undefined;
    await client?.end().catch(() => {});
  }

  private async listen(ready?: () => void) {
    const client = new pg.Client({ connectionString: this.connectionString, keepAlive: true });
    this.client = client;
    let dropped = false;
    const drop = (why: string) => {
      if (dropped) return;
      dropped = true;
      if (this.client === client) this.client = undefined;
      client.end().catch(() => {});
      if (this.stopped) return;
      const delay = Math.min(this.minDelayMs * 2 ** this.failures++, this.maxDelayMs);
      this.warn(`memory feed lost its database connection (${why}); listening again in ${delay} ms`);
      this.timer = setTimeout(() => this.listen(ready), delay);
    };
    client.on("error", (e) => drop(errorText(e)));
    client.on("end", () => drop("connection ended"));
    client.on("notification", (n) => this.deliver(n.payload));
    try {
      await client.connect();
      await client.query(`listen ${CHANNEL}`);
      this.failures = 0;
      ready?.();
    } catch (e) {
      drop(errorText(e));
    }
  }

  private deliver(payload: string | undefined) {
    let event: MemoryEvent;
    try {
      event = JSON.parse(payload ?? "");
    } catch {
      return this.warn(`memory feed ignored a notification it could not read (${Buffer.byteLength(payload ?? "")} bytes)`);
    }
    for (const fn of this.subscribed.keys()) fn(event);
  }
}
