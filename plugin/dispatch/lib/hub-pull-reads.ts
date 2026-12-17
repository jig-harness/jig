/**
 * Pull-request facts extracted from the hub's copy for the dispatcher's
 * secondary tick reads: reviewer-failure recovery (`servedCheckRuns`,
 * `servedReviews`), execution-plan merge proofs (`heldMergeProof`,
 * `heldLinkedPullView`), and pickup-condition liveness (`heldPullLiveness`).
 */
import { PULL_READ_INCOMPLETE } from "../../hub/core/world-operations.ts";
import {
  type HeldCheckRun,
  heldCheckRuns,
  heldFact,
  heldIncomplete,
  heldReviews,
  type HubHeld,
} from "../../hub/host/held.ts";
import { isRecord } from "../../shared/guards.ts";
import { log } from "../../shared/log.ts";
import { isMergeFact, type MergeFact } from "./merge-facts.ts";
import type { PullFact } from "../../skills/do-item/scripts/lib/linked-pr.ts";
import type { ThreadComments } from "../../skills/drive-pr/scripts/lib/thread-comments.ts";

/** Lazy per-PR lookup table matching `Map.get`. */
export type PullLookup<T> = Pick<ReadonlyMap<number, T>, "get">;

/** Per-PR hub copies supplied to `readDrives` for park threads and reviewer-failure recovery. */
export interface HubDriveReads {
  parkThreads?: PullLookup<ReadonlyMap<string, ThreadComments>>;
  checkRuns?: PullLookup<{ head: string; runs: HeldCheckRun[] }>;
  reviews?: PullLookup<Record<string, unknown>[]>;
}

/** Lazy cached `readPark` hub options for `pr`: evaluates `parkThreads` only when read. */
export function hubParkOf(
  hub: HubDriveReads | undefined,
  pr: number,
  login: string | null | undefined,
) {
  let cached: ReadonlyMap<string, ThreadComments> | undefined;
  let loaded = false;
  return {
    get threads() {
      if (!loaded) {
        loaded = true;
        cached = hub?.parkThreads?.get(pr);
      }
      return cached;
    },
    login,
  };
}

/** Lazy cached reviewer check runs and reviews for `pr` from `hub`, or undefined when `hub` is absent. */
export function hubReviewerOf(hub: HubDriveReads | undefined, pr: number) {
  if (hub === undefined) return undefined;
  let checks: { head: string; runs: HeldCheckRun[] } | undefined;
  let checksLoaded = false;
  let reviews: Record<string, unknown>[] | undefined;
  let reviewsLoaded = false;
  return {
    get checkRuns() {
      if (!checksLoaded) {
        checksLoaded = true;
        checks = hub.checkRuns?.get(pr);
      }
      return checks;
    },
    get reviews() {
      if (!reviewsLoaded) {
        reviewsLoaded = true;
        reviews = hub.reviews?.get(pr);
      }
      return reviews;
    },
  };
}

/** A tick-scoped hub lookup for one pull request, used by plan merge proofs and pickup-condition liveness. */
export type HubPullLookup = (
  pr: number,
  part: "plan-merge" | "pickup-condition",
) => Promise<HubHeld | null>;

/**
 * Each open pull request's latest check runs on its head commit, where the
 * hub's copy holds them whole (including app, title, summary and times).
 */
export function servedCheckRuns(
  pulls: ReadonlyMap<number, HubHeld>,
  onMalformed?: (pull: number, reason: string) => void,
): Map<number, { head: string; runs: HeldCheckRun[] }> {
  const out = new Map<number, { head: string; runs: HeldCheckRun[] }>();
  for (const [number, held] of pulls) {
    const head = heldFact(held, "head");
    if (typeof head !== "string" || head === "") continue;
    const checks = heldCheckRuns(held, head);
    if (checks.ok) out.set(number, { head, runs: checks.value });
    else if (checks.why === "malformed")
      onMalformed?.(number, "malformed check runs in the hub's copy");
  }
  return out;
}

/**
 * Each open pull request's submitted reviews, oldest first, where the hub's
 * copy holds them whole.
 */
export function servedReviews(
  pulls: ReadonlyMap<number, HubHeld>,
  onMalformed?: (pull: number, reason: string) => void,
): Map<number, Record<string, unknown>[]> {
  const out = new Map<number, Record<string, unknown>[]>();
  for (const [number, held] of pulls) {
    const reviews = heldReviews(held);
    if (reviews.ok) out.set(number, reviews.value);
    else if (reviews.why === "malformed")
      onMalformed?.(number, "malformed reviews in the hub's copy");
  }
  return out;
}

/**
 * Whether every named header fact was confirmed by the same read that held
 * an incomplete pull request at its limits (`PULL_READ_INCOMPLETE`).
 */
function headerConfirmed(held: HubHeld, names: readonly string[]): boolean {
  if (heldIncomplete(held) === null) return true;
  const hold = held.facts[PULL_READ_INCOMPLETE];
  const at = hold?.confirmedAt ?? null;
  const written = hold?.copiedAt ?? null;
  return (
    at !== null &&
    written !== null &&
    names.every((name) => {
      const entry = held.facts[name];
      return entry?.confirmedAt === at && entry.copiedAt === written;
    })
  );
}

const isText = (value: unknown): value is string => typeof value === "string";

function warnMalformedPull(held: HubHeld, what: string): null {
  log.warn(
    "the hub's copy of a pull request did not read, so it is read on the forge",
    {
      target: held.target,
      what,
    },
  );
  return null;
}

const FILE_COMPARE_KEYS = ["head", "baseRef", "baseHead"] as const;

/**
 * The immutable merge proof (`mergedAt`, `base`, complete `files`) of a
 * merged pull request from the hub's copy; null when the copy is incomplete,
 * not merged, or lacks a complete file listing matching its head and base.
 */
export function heldMergeProof(held: HubHeld): MergeFact | null {
  if (heldIncomplete(held) !== null) return null;
  if (held.open || heldFact(held, "merged") !== true) return null;
  const mergedAt = heldFact(held, "mergedAt");
  const base = heldFact(held, "baseRef");
  const files = heldFact(held, "files");
  if (files === undefined || (isRecord(files) && files.complete === false))
    return null;
  if (
    !isText(mergedAt) ||
    !isText(base) ||
    !isRecord(files) ||
    files.complete !== true ||
    !FILE_COMPARE_KEYS.every((name) => isText(files[name])) ||
    !Array.isArray(files.names) ||
    !files.names.every((name) => isText(name) && name !== "")
  )
    return warnMalformedPull(held, "merge proof");
  if (!FILE_COMPARE_KEYS.every((name) => files[name] === heldFact(held, name)))
    return null;
  const proof = { mergedAt, base, files: files.names as string[] };
  return isMergeFact(proof) ? proof : warnMalformedPull(held, "merge proof");
}

function pullNumberOf(target: string): number | null {
  const match = /^pull:(\d+)$/.exec(target);
  const number = Number(match?.[1]);
  return match !== null && Number.isSafeInteger(number) && number > 0
    ? number
    : null;
}

function linkedPullState(held: HubHeld): "OPEN" | "MERGED" | "CLOSED" | null {
  const liveness = heldPullLiveness(held);
  if (liveness === null) return null;
  return liveness === "open"
    ? "OPEN"
    : liveness === "cleared"
      ? "MERGED"
      : "CLOSED";
}

/**
 * One pull request in the shape `linked-pr.ts`'s `view` returns; null when
 * the copy belongs to another repository or lacks any required header fact.
 */
export function heldLinkedPullView(
  held: HubHeld,
  repository: string,
): (PullFact & { body: string }) | null {
  const number = pullNumberOf(held.target);
  if (number === null) return warnMalformedPull(held, "linked pull target");
  if (!headerConfirmed(held, ["state", "merged", "url", "baseRef", "body"]))
    return null;
  const state = linkedPullState(held);
  if (state === null) return null;
  const url = heldFact(held, "url");
  const baseRef = heldFact(held, "baseRef");
  const body = heldFact(held, "body");
  const prefix = `https://github.com/${repository.toLowerCase()}/pull/`;
  if (
    !isText(url) ||
    !url.toLowerCase().startsWith(prefix) ||
    !isText(baseRef) ||
    baseRef === "" ||
    (body !== null && !isText(body))
  )
    return warnMalformedPull(held, "linked pull view");
  return { number, url, state, baseRefName: baseRef, body: body ?? "" };
}

/**
 * Whether a pull request waiting on a `pr-merged` pickup hold is still open,
 * merged (`cleared`), or closed unmerged, from the hub's copy; null when
 * the header facts are missing, unconfirmed on a capped read, or disagree.
 */
export function heldPullLiveness(
  held: HubHeld,
): "open" | "cleared" | "closed-unmerged" | null {
  if (!headerConfirmed(held, ["state", "merged"])) return null;
  const state = heldFact(held, "state");
  const merged = heldFact(held, "merged");
  if (state === "open" && held.open && merged === false) return "open";
  if (state === "closed" && !held.open && merged === true) return "cleared";
  if (state === "closed" && !held.open && merged === false)
    return "closed-unmerged";
  return warnMalformedPull(held, "pull liveness");
}
