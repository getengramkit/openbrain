// Open WebUI reaches OpenBrain with one client token for all its users. With ENABLE_FORWARD_USER_INFO_HEADERS
// and FORWARD_USER_INFO_HEADER_JWT_SECRET set, it also names the signed-in user in each tool call: an HS256 JWT
// in X-OpenWebUI-User-Jwt with claims sub, email, name, role, iss "open-webui", iat and exp (iat + 300 s).
// OpenBrain checks it with the same secret (OPENWEBUI_JWT_SECRET) and acts as the person with that email.
import { createHmac, timingSafeEqual } from "node:crypto";

// The client name of the token Open WebUI signs in with (npm run account -- token <name> --client open-webui).
export const OPENWEBUI_CLIENT = "open-webui";
export const OPENWEBUI_JWT_HEADER = "x-openwebui-user-jwt";
// Clock skew allowed between Open WebUI's host and this one.
const LEEWAY_S = 30;

/** Why an Open WebUI user JWT cannot be trusted; the message is safe to show the caller. */
export class InvalidWebuiUser extends Error {}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

function decode(part: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** The lowercased email an Open WebUI user JWT names, once its signature, issuer and times check out. */
export function webuiUser(jwt: string | undefined, secret: string, now = Date.now() / 1000): { email: string } {
  if (!jwt) throw new InvalidWebuiUser(`missing X-OpenWebUI-User-Jwt: Open WebUI must forward user info as a signed JWT`);
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts.every((p) => BASE64URL.test(p))) throw new InvalidWebuiUser("X-OpenWebUI-User-Jwt is not a JWT");
  const [header, payload, signature] = parts as [string, string, string];

  // The signature is checked before anything in the token is believed.
  const expected = createHmac("sha256", secret).update(`${header}.${payload}`).digest();
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected) || given.toString("base64url") !== signature) {
    throw new InvalidWebuiUser("X-OpenWebUI-User-Jwt signature does not match OPENWEBUI_JWT_SECRET");
  }

  const head = decode(header);
  const claims = decode(payload);
  if (head?.alg !== "HS256") throw new InvalidWebuiUser("X-OpenWebUI-User-Jwt is not signed with HS256");
  if (!claims || claims.iss !== "open-webui") throw new InvalidWebuiUser("X-OpenWebUI-User-Jwt was not issued by open-webui");
  if (typeof claims.exp !== "number" || claims.exp + LEEWAY_S < now) throw new InvalidWebuiUser("X-OpenWebUI-User-Jwt has expired or has no exp");
  if (typeof claims.iat === "number" && claims.iat - LEEWAY_S > now) throw new InvalidWebuiUser("X-OpenWebUI-User-Jwt was issued in the future");
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (!email) throw new InvalidWebuiUser("X-OpenWebUI-User-Jwt names no email");
  return { email };
}
