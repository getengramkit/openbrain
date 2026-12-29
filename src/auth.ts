// Dashboard login: scrypt password hashes (one per person, in the account table) and an HMAC-signed
// session cookie that names the account it belongs to. The signature covers the password hash too, so a new password
// ends the sessions made with the old one.
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Account, Login } from "./accounts.ts";

const SESSION_DAYS = 30;
export const SESSION_COOKIE = "ob_session";

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return `scrypt:${salt.toString("base64url")}:${hash.toString("base64url")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split(":");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = scryptSync(password, Buffer.from(salt, "base64url"), expected.length);
  return timingSafeEqual(actual, expected);
}

const sign = (value: string, secret: string) => createHmac("sha256", secret).update(value).digest("base64url");

export function createSession(secret: string, { account, passwordHash }: Login): { token: string; maxAge: number } {
  const maxAge = SESSION_DAYS * 86400;
  const value = `${account.id}.${Math.floor(Date.now() / 1000) + maxAge}`;
  return { token: `${value}.${sign(`${value}.${passwordHash}`, secret)}`, maxAge };
}

/**
 * The account a session cookie belongs to, or null when it is missing, forged or expired, or when find has no such
 * person (any more).
 */
export async function sessionAccount(token: string | undefined, secret: string, find: (id: number) => Promise<Login | null>): Promise<Account | null> {
  const [id, expires, mac] = (token ?? "").split(".");
  if (!id || !/^\d{1,15}$/.test(id) || !expires || !mac || !(Number(expires) >= Date.now() / 1000)) return null;
  const person = await find(Number(id));
  if (!person) return null;
  const expected = Buffer.from(sign(`${id}.${expires}.${person.passwordHash}`, secret));
  const given = Buffer.from(mac);
  return given.length === expected.length && timingSafeEqual(given, expected) ? person.account : null;
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

// After 10 failed logins in 15 minutes, refuse logins until the oldest failure ages out.
export class LoginLimiter {
  failures: number[] = [];
  windowMs = 15 * 60 * 1000;
  max = 10;
  allowed(): boolean {
    const cutoff = Date.now() - this.windowMs;
    this.failures = this.failures.filter((t) => t > cutoff);
    return this.failures.length < this.max;
  }
  fail() {
    this.failures.push(Date.now());
  }
}
