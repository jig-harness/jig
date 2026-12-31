// Scope: a write that a request limit refused. It applied nothing, so it costs
// its effect no try.
import { RATE_LIMITS, RateLimited } from "../publisher/problem.ts";
import type { RefusalProof } from "./journal.ts";

const RATE_REFUSALS = {
  "tracker.write": "tracker-http-rejected",
  "forge.write": "forge-http-rejected",
} as const;

/** A write's refusal for a request limit, which applied nothing. */
export const rateRefusal = (proof: object | null): boolean =>
  proof !== null &&
  "kind" in proof &&
  Object.values(RATE_REFUSALS).some((kind) => kind === proof.kind) &&
  (!("httpStatus" in proof) ||
    proof.httpStatus === 429 ||
    proof.httpStatus === 403) &&
  "reason" in proof &&
  typeof proof.reason === "string" &&
  RATE_LIMITS.has(proof.reason);

/** The proof of a tracker or forge write that a request limit refused before
 * applying it; undefined for any other failure, which may have applied. */
export function throttledRefusal(
  error: unknown,
  effectKind: string,
  nowMs: number,
): RefusalProof | undefined {
  if (
    !(error instanceof RateLimited) ||
    !Object.hasOwn(RATE_REFUSALS, effectKind)
  )
    return undefined;
  return {
    kind: RATE_REFUSALS[effectKind as keyof typeof RATE_REFUSALS],
    ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
    refusedAtMs: nowMs,
    reason: error.message,
  };
}
