import { AllowanceUsedUp, AlreadySuperseded, Conflict, Forbidden, InvalidMemory, NotFound, SecretDetected } from "./memory.ts";

// HTTP status for errors whose message is safe and useful to show the caller; undefined for anything else.
export function statusOf(e: unknown): number | undefined {
  if (e instanceof InvalidMemory) return 400;
  if (e instanceof Forbidden) return 403;
  if (e instanceof NotFound) return 404;
  if (e instanceof Conflict) return 409;
  if (e instanceof AlreadySuperseded) return 409;
  if (e instanceof SecretDetected) return 422;
  if (e instanceof AllowanceUsedUp) return 429;
  return undefined;
}

export const publicMessage = (e: unknown) => (statusOf(e) ? (e as Error).message : undefined);
