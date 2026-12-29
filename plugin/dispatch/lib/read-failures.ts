/**
 * What a tick does with a read a failed call to an outside system stopped
 * ([design/outbound-calls.md](../../../design/outbound-calls.md), "What a
 * reader does without an answer"):
 *
 * - The read carries the call's failure class (`ReadFailure`), read from
 *   the failure itself (`readFailureOf`), never from its message.
 * - A repository whose every failed read is of a class that clears by
 *   waiting (`rate-limited`, `unreachable`, `server-fault`, `too-costly`)
 *   waits (`waitingFailures`): it does not fail the tick while it is under
 *   its threshold. A `rate-limited` read is under it until its reset and is
 *   not counted in the failure ledger; any other is counted in a row, and
 *   at `failures.notify_after` failures in a row it fails the tick and a
 *   person is told (`waitsOut`). The close overrides that wait when every
 *   repository read was refused: the tick exits 1, with its own alert row
 *   also unchanged while every refusal is a pre-reset rate limit.
 * - The reads a turn makes for one item (its comments, its drive ledger and
 *   park answers, its base branch's head, its follow-up or claim markers)
 *   carry their call's class on the item's `unplaced` row, and follow the
 *   same policy; a read that answered but does not parse carries none and
 *   fails the turn.
 * - A parked drive's review thread the forge answered `not-found` is an
 *   absence, and an absence is an answer (`answeredByAbsence`, in
 *   `absence.ts`): it stays on the item's row with its class, and fails
 *   neither the repository's turn, the tick nor the failure ledger, and
 *   nobody is told. Any other `not-found` (a base branch's head, a
 *   repository's own record) fails the turn.
 * - A refused credential is told at once: its row
 *   counts as `failures.notify_after` failures (`toldAtOnce`).
 * - The forge's reading of a repository is kept with its time
 *   (`keepForgeReading`), so a tick whose forge read waits shows the last
 *   one with its age (`lastForgeReading`).
 */
import {
  clearsByWaiting,
  failureOf,
  outboundOf,
  type OutboundFailure,
  POLICIES,
} from "../../shared/outbound/failure.ts";
import type { Failure } from "../../shared/outcome.ts";
import { answeredByAbsence } from "./absence.ts";
import type { FailureSettings } from "./failures.ts";
import { type PickupReads, pickupReads } from "./pickup-reads.ts";
import type { ReadFailure, RepoReport } from "./types.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";

/** A call's failure as a read keeps it. */
function readFailure(outbound: OutboundFailure): ReadFailure {
  return {
    class: outbound.code,
    ...(outbound.account === undefined ? {} : { account: outbound.account }),
    ...(outbound.until === undefined
      ? {}
      : { until: isoFromMs(outbound.until) }),
    ...(outbound.quota === undefined ? {} : { quota: outbound.quota }),
    ...(outbound.noCredential === true ? { noCredential: true } : {}),
  };
}

/** The failure class a thrown error stands for; `undefined` when it names none (a defect). */
export function readFailureOfError(error: unknown): ReadFailure | undefined {
  const thrown = failureOf(error);
  return thrown.code === "invalid" ? undefined : readFailure(thrown);
}

/**
 * The failure class of a read's failure: the call's it carries, else what
 * its cause or a thrown error says; `undefined` when no call failed it.
 */
export function readFailureOf(failure: Failure): ReadFailure | undefined {
  const outbound = outboundOf(failure);
  if (outbound !== null) return readFailure(outbound);
  if (failure.cause === undefined) return undefined;
  const thrown = failureOf(failure.cause);
  return thrown.code === "invalid" ? undefined : readFailure(thrown);
}

/**
 * The one failure a record keeps for several failed reads, `undefined` when
 * one of them has no class: a failure waiting does not clear is kept over
 * one that does (so the record is not waited out), and one told at once (a
 * refused credential) over another that does not clear, and of failures that all clear by waiting, one
 * that counts in the failure ledger over a rate limit, else the later reset.
 */
export function combinedFailure(
  failures: readonly (ReadFailure | undefined)[],
): ReadFailure | undefined {
  const chosen = chooseFailure(failures);
  if (chosen?.noCredential !== true) return chosen;
  // The no-credential mark discharges a record only when every failed read carries it.
  if (failures.every((f) => f?.noCredential === true)) return chosen;
  const { noCredential: _mark, ...unmarked } = chosen;
  return unmarked;
}

/** The failure `combinedFailure` selects, before the no-credential mark is judged over every read. */
function chooseFailure(
  failures: readonly (ReadFailure | undefined)[],
): ReadFailure | undefined {
  const known = failures.filter((f): f is ReadFailure => f !== undefined);
  const stuck = known.filter((f) => !clearsByWaiting(f.class));
  const told = stuck.find((f) => POLICIES[f.class].told === "at-once");
  if (told ?? stuck[0]) return told ?? stuck[0];
  if (known.length < failures.length) return undefined;
  const counted = known.find((f) => f.class !== "rate-limited");
  if (counted !== undefined) return counted;
  return known.reduce<ReadFailure | undefined>(
    (late, f) =>
      late === undefined || (f.until ?? "") > (late.until ?? "") ? f : late,
    undefined,
  );
}

/**
 * The failed reads of a repository's turn when every one of them waits: a
 * refusal or a record a failed call of a class that clears by waiting
 * caused. `null` when the turn did not fail, or something in it failed
 * that waiting does not clear (a defect, an unreadable record, a refusal
 * no call caused).
 */
export function waitingFailures(report: RepoReport): ReadFailure[] | null {
  if ((report.stageDefects?.length ?? 0) > 0) return null;
  // A row a failed call of a known class cut waits with the rest; any other failed row, and the outcome log, do not.
  if (
    report.unplaced.some(
      (u) =>
        (u.readFailed === true && u.failure === undefined) ||
        u.target === "the outcome log",
    )
  )
    return null;
  const failed = [
    ...(report.refused === null ? [] : [report.refusedBy]),
    ...failedReads(report),
  ];
  if (failed.length === 0) return null;
  const waiting = failed.filter(
    (f): f is ReadFailure => f !== undefined && clearsByWaiting(f.class),
  );
  return waiting.length === failed.length ? waiting : null;
}

/** The class of each failed read of the turn, a repository's record's or one item's; `undefined` for one no call's class explains. An item's read answered by an absence is no failure of the turn. */
function failedReads(report: RepoReport): (ReadFailure | undefined)[] {
  return [
    ...report.records.filter((r) => !r.ok).map((r) => r.failure),
    ...report.unplaced
      .filter((u) => u.readFailed === true && !answeredByAbsence(u))
      .map((u) => u.failure),
  ];
}

/** Whether a failed read of the turn, a repository's or one item's, is of a class a person is told of at once: a refused credential. */
export function toldAtOnce(report: RepoReport): boolean {
  return [report.refusedBy, ...failedReads(report)].some(
    (f) => f !== undefined && POLICIES[f.class].told === "at-once",
  );
}

/** Whether every waiting failure is a rate limit before its reset: nothing to count. */
export function onlyRateLimited(
  waiting: readonly ReadFailure[],
  nowMs: number,
): boolean {
  return waiting.every(
    (f) =>
      f.class === "rate-limited" &&
      (f.until === undefined || parseMs(f.until) > nowMs),
  );
}

/**
 * Whether a repository's turn waits out its failure this tick rather than
 * failing it: every failed read waits, and either all are rate limits
 * before their reset or the failures in a row, this one counted
 * (`priorCount + 1`), are fewer than `failures.notify_after`.
 */
export function waitsOut(
  report: RepoReport,
  priorCount: number,
  settings: Pick<FailureSettings, "notifyAfter">,
  nowMs: number,
): boolean {
  const waiting = waitingFailures(report);
  if (waiting === null) return false;
  return (
    onlyRateLimited(waiting, nowMs) || priorCount + 1 < settings.notifyAfter
  );
}

/** One repository's forge reading as a tick last took it. */
interface KeptReading {
  atMs: number;
  detail: string;
}

const readingKey = (path: string) => `forge:reading:${path}`;

/** Keep the forge's reading of the repository at `path`, read whole at `nowMs`. */
export function keepForgeReading(
  path: string,
  detail: string,
  nowMs: number,
  store: PickupReads = pickupReads,
): void {
  store.set(readingKey(path), { atMs: nowMs, detail });
}

/** How long ago `atMs` was, in a few words. */
export function ageOf(atMs: number, nowMs: number): string {
  const minutes = Math.max(0, Math.round((nowMs - atMs) / 60_000));
  if (minutes < 120) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** The last forge reading of the repository at `path`, with its time and age, as a clause; empty when none is kept. */
export function lastForgeReading(
  path: string,
  nowMs: number,
  store: PickupReads = pickupReads,
): string {
  const kept = store.get<KeptReading>(readingKey(path));
  if (
    kept === null ||
    typeof kept.atMs !== "number" ||
    typeof kept.detail !== "string"
  )
    return "";
  return `; the last reading, of ${isoFromMs(kept.atMs)} (${ageOf(kept.atMs, nowMs)} old): ${kept.detail}`;
}
