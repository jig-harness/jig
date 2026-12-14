/**
 * The claim calls' bodies on the host protocol, read and bounded
 * ([design/control-plane.md § The host protocol](../../../design/control-plane.md#the-host-protocol)):
 * a claim's target (a repository and a stage's pull request or item key),
 * the attempt a call names, the launch metadata and end a host writes, the
 * leases one `renew` names, and what a `hello` adds for claims: the free
 * slots the host declares and the claims it replays.
 */
import {
  CLAIM_STAGES,
  type ClaimStage,
  MAX_ATTEMPT,
  REPLAYED_CLAIM,
} from "./claim-operations.ts";
import { asObject, repoSlug } from "./host-wire.ts";

/** The capability a hub's `hello` answer names when it serves `claim`, `check`, `renew` and `end`. */
export const CLAIMS_CAPABILITY = "claims-v1";
/** The most leases one `renew` names, and the most claims one `hello` replays. */
const RENEW_LIMIT = 500;
const REPLAY_LIMIT = 100;
/** The most free slots a host declares. */
const SLOTS_LIMIT = 1_000;
/** The most bytes of JSON a claim's launch metadata or its end holds. */
const CLAIM_JSON_BYTES = 4_096;

/** A claim's target as a call names it. */
export interface ClaimTarget {
  readonly repository: string;
  readonly stage: ClaimStage;
  /** The pull request of a drive or a follow-up; null for a pickup. */
  readonly pr: number | null;
  /** The tracker item's work key of a pickup; null for a pull request's stage. */
  readonly item: string | null;
  /** The target's name in the repository's partition: `pull:<pr>` or `item:<key>`. */
  readonly target: string;
}

/** A claim of one attempt, as `check`, `renew`, `end` and a replay name it. */
export interface AttemptTarget extends ClaimTarget {
  readonly attempt: number;
}

const ITEM = /^[^\p{Cc}\p{Cf}]{1,128}$/u;

/** An attempt a call may name: a count from 1 up to the highest a claim takes. */
function attempt(value: unknown): value is number {
  return count(value) && value <= MAX_ATTEMPT;
}

function count(value: unknown, least = 1): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= least
  );
}

/** A claim's target in `input`, or null where it names none. */
function readClaimTarget(input: Record<string, unknown>): ClaimTarget | null {
  const { repository, stage, pr, item } = input;
  if (typeof repository !== "string") return null;
  const slug = repoSlug(repository);
  if (slug === null || !(CLAIM_STAGES as readonly unknown[]).includes(stage))
    return null;
  if (stage === "pickup") {
    if (typeof item !== "string" || !ITEM.test(item) || pr !== undefined)
      return null;
    return {
      repository: slug,
      stage,
      pr: null,
      item,
      target: `item:${item}`,
    };
  }
  if (!count(pr) || pr > 9_999_999_999 || item !== undefined) return null;
  return {
    repository: slug,
    stage: stage as ClaimStage,
    pr,
    item: null,
    target: `pull:${pr}`,
  };
}

/** A claim's target and attempt in `input`, or null. */
export function readAttemptTarget(
  input: Record<string, unknown>,
): AttemptTarget | null {
  const target = readClaimTarget(input);
  return target !== null && attempt(input.attempt)
    ? { ...target, attempt: input.attempt }
    : null;
}

/** `value`, an optional JSON object, as bounded JSON text; `"{}"` when absent, null when it is no object or too large. */
function boundedJson(value: unknown, required = false): string | null {
  if (value === undefined) return required ? null : "{}";
  const object = asObject(value);
  if (object === null) return null;
  const text = JSON.stringify(object);
  return new TextEncoder().encode(text).byteLength <= CLAIM_JSON_BYTES
    ? text
    : null;
}

/** What one `claim` call asks. */
export interface ClaimRequest {
  readonly target: ClaimTarget;
  /** The attempt the host asks for at the least, as the forge numbers a drive's launches. */
  readonly attempt?: number;
  readonly claim: string;
}

/**
 * What one `claim` call asks, or null. The launch metadata may not be the
 * hub's own replay marker: only a restore writes that, and a grant that
 * carried it would take a slot its end never gives back.
 */
export function readClaimRequest(
  input: Record<string, unknown>,
): ClaimRequest | null {
  const target = readClaimTarget(input);
  const claim = boundedJson(input.claim);
  if (target === null || claim === null || claim === REPLAYED_CLAIM)
    return null;
  if (input.attempt === undefined) return { target, claim };
  return attempt(input.attempt)
    ? { target, attempt: input.attempt, claim }
    : null;
}

/** What one `end` call asks. */
export interface EndRequest {
  readonly target: AttemptTarget;
  readonly end: string;
}

export function readEndRequest(
  input: Record<string, unknown>,
): EndRequest | null {
  const target = readAttemptTarget(input);
  const end = boundedJson(input.end, true);
  return target === null || end === null ? null : { target, end };
}

/** The leases one `renew` names, each a claim's target and attempt; null where one does not read or there are too many. */
export function readLeases(
  input: Record<string, unknown>,
): AttemptTarget[] | null {
  return attemptTargets(input.leases, RENEW_LIMIT);
}

/** `value` as a list of at most `limit` claims, each with its attempt; null where it is no list, is too long or one does not read. */
function attemptTargets(value: unknown, limit: number): AttemptTarget[] | null {
  if (!Array.isArray(value) || value.length > limit) return null;
  const read: AttemptTarget[] = [];
  for (const item of value) {
    const object = asObject(item);
    const target = object === null ? null : readAttemptTarget(object);
    if (target === null) return null;
    read.push(target);
  }
  return read;
}

/** What a `hello` adds for claims: the free slots it declares, and the claims it replays; each absent when the host sent none. */
export interface HelloClaims {
  readonly slots: number | null;
  readonly replayed: readonly AttemptTarget[];
}

/** A `hello`'s claim fields, or null where one is present and does not read. */
export function readHelloClaims(
  input: Record<string, unknown>,
): HelloClaims | null {
  const { slots, claims } = input;
  if (slots !== undefined && (!count(slots, 0) || slots > SLOTS_LIMIT))
    return null;
  const replayed =
    claims === undefined ? [] : attemptTargets(claims, REPLAY_LIMIT);
  return replayed === null ? null : { slots: slots ?? null, replayed };
}

/** How a call names a claim back to its host. */
export function named(target: ClaimTarget): Record<string, unknown> {
  return {
    repository: target.repository,
    stage: target.stage,
    ...(target.pr === null ? { item: target.item } : { pr: target.pr }),
  };
}
