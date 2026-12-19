// Scope: the two refusals every source-binding operation returns as a value,
// and the carrier that brings one out of a deep read to the operation that
// returns it.
import type { VerifiedBinding } from "./binding.ts";

interface AuthorityUnverified {
  status: 403;
  code: "authority-unverified";
  reason: string;
}

interface StaleGeneration {
  status: 409;
  code: "stale-generation";
  reason: string;
  /** The binding the registry holds now, when a reread found one. */
  observed?: VerifiedBinding;
}

export type Refusal = AuthorityUnverified | StaleGeneration;

export function authorityUnverified(reason: string): AuthorityUnverified {
  return { status: 403, code: "authority-unverified", reason };
}

export function staleGeneration(
  reason: string,
  observed?: VerifiedBinding,
): StaleGeneration {
  const refusal: StaleGeneration = {
    status: 409,
    code: "stale-generation",
    reason,
  };
  if (observed !== undefined) refusal.observed = observed;
  return refusal;
}

/** Whether an operation's answer is a refusal rather than what it was asked for. */
export function isRefusal(value: object): value is Refusal {
  return "code" in value;
}

/** A refusal on its way out of a read, settled into a value by the operation. */
export class Refused extends Error {
  readonly refusal: Refusal;

  constructor(refusal: Refusal) {
    super(`${refusal.code}: ${refusal.reason}`);
    this.name = "Refused";
    this.refusal = refusal;
  }
}

/** Stops the operation with `403 authority-unverified`. */
export function refuse(reason: string): never {
  throw new Refused(authorityUnverified(reason));
}

/** Stops the operation with `409 stale-generation`. */
export function refuseStale(reason: string, observed?: VerifiedBinding): never {
  throw new Refused(staleGeneration(reason, observed));
}

/** An error's message, or its text when it is not an error. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs an operation and returns its refusal as a value: any failure that
 * is not a refusal (an adapter or a defect) fails closed too.
 */
export async function settle<T>(run: () => Promise<T>): Promise<T | Refusal> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    return authorityUnverified(`verification-failed: ${messageOf(error)}`);
  }
}
