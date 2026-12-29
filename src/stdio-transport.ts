import type { RequestId } from "@modelcontextprotocol/sdk/types.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// How long calls still running when the client closes stdin have to finish.
const DRAIN_MS = 10_000;

// A stdio transport that ends the process once the client has closed stdin and every request it sent is answered.
export function stdioUntilClosed(): StdioServerTransport {
  const transport = new StdioServerTransport();
  const unanswered = new Set<RequestId>();
  let closed = false;
  // Once stdout has handed over everything written to it: exiting drops the rest.
  const leave = () => { if (closed && unanswered.size === 0) process.stdout.write("", () => process.exit(0)); };
  // The server's own handler is chained after this one when it connects.
  transport.onmessage = (m) => { if ("method" in m && "id" in m) unanswered.add(m.id); };
  const send = transport.send.bind(transport);
  transport.send = async (m) => {
    await send(m);
    if (!("method" in m) && m.id !== undefined) unanswered.delete(m.id);
    leave();
  };
  process.stdin.on("end", () => {
    closed = true;
    leave();
    setTimeout(() => process.exit(0), DRAIN_MS);
  });
  return transport;
}
