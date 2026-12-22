/**
 * `events`: the drive's recoveries, kept in the drive state and mirrored to
 * the ledger so `loop-metrics.ts` can count them for
 * a pull request whichever clone drove it.
 *
 *   - `restart`: the driver restarted itself from a stop that needs no
 *     decision: `pass-deadline` (a pass killed at its deadline),
 *     `background-pending` (a pass that ended with a background task still
 *     running), `stall` (the one extra round after two passes that changed
 *     nothing) or `pass-transport` (a pass restarted after a confirmed
 *     transient provider transport reset).
 *   - `rearm`: a stopped drive was picked up again from its durable state:
 *     `quota-account` (another account after a usage wall),
 *     `quota-reset` (the wall's reset passed), `window-reopened` (a person
 *     said the window reopened), `answered` (every parked item answered) or
 *     `provisional` (under `wide`, the unanswered parks handed on to be
 *     decided provisionally).
 *   - `stop`: the driver exited, its cause the exit code (`0` converged,
 *     `8` HITL-parked, …) or `unknown` (a thrown refusal or a crash), so a
 *     report reads how the drive last ended from the state as well as from
 *     the ledger. A dry run records none. `leftWork` records, on a stall,
 *     check-runs listing stop and pass deadline the driver did not restart
 *     from, whether the stop
 *     measured work in its tree that no push carries (uncommitted edits, an
 *     open git operation, unpushed commits), and `tree` names that tree
 *     (`<actor>@<host>`): the dispatcher re-drives such a stop that left
 *     work only in that tree, and a re-arm in that tree inherits the edits as
 *     its own. A stall or listing stop without `leftWork` was never measured,
 *     so it is read as possibly holding work; a deadline's, written by a
 *     driver that did not record it, is read as holding none. `listingPages`
 *     records, on a `CHECK_RUNS_UNREADABLE` stop, how many pages of the
 *     head's check-runs listing were read. `until` records, on
 *     a stop on the forge's spent rate limit, when the limit resets: the
 *     dispatcher re-drives it from then. `finish` records, on a stall
 *     whose passes all ended `finish-round.ts` on the same state, that state
 *     and the last pass's reason (`round-finish.ts`): the dispatcher hands a
 *     stall held by a failed push to a person rather than re-driving it onto
 *     the same refusal, and the ledger's summary names it. `reasons`
 *     records, on every stall, how its passes finished: the last reasons
 *     they recorded and how many recorded none (`StallReasons`), which the
 *     stop's line, the ledger's summary and the dispatcher's `why` name.
 *
 * Takeovers have their own record (`takeover.ts`). Optional in a stored
 * state: a file written before the field existed reads as no events.
 */
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { redactReportText } from "../../../../shared/closing-report.ts";
import { fail } from "../../../../../../../plugin/shared/drive/cli.ts";
import type { StateStore } from "./store.ts";
import {
  currentIso,
  parseMs,
} from "../../../../../../../plugin/shared/time.ts";
import { probeStopOf } from "../status/probe-stop.ts";
import { recordCiAction } from "./ci-actions.ts";

import { EVENT_CAUSES } from "./ledger-values.ts";
export type EventKind = keyof typeof EVENT_CAUSES | "stop";

export interface DriveEvent {
  at: string;
  round: number;
  kind: EventKind;
  cause: string;
  /** On a `stop`: whether it measured work in its tree that no push carries; absent when it never measured. */
  leftWork?: boolean;
  /** On a `stop` that measured: the tree it ran in, `<actor>@<host>`. */
  tree?: string;
  /** Commit whose reviewer failed, witnessed by the status probe. */
  reviewerHead?: string;
  /** GitHub App that owns the reviewer check, when configured. */
  reviewerApp?: string;
  /** Present when the reviewer's check on `reviewerHead` said it will not retry. */
  reviewerGaveUp?: true;
  /** On a `stop` for a check-runs listing cut short: the pages it read. */
  listingPages?: number;
  /** On a `stop` on the forge's spent rate limit: when the limit resets, an instant. The ledger's shape leaves the field open, so a reader takes it only when it is an instant (`stopInstant`) and a malformed value never makes the ledger unreadable. */
  until?: unknown;
  /** A status probe report on a stop whose exit was passed through. */
  probe?: unknown;
  /** On a stall's `stop`: the `finish-round.ts` state every stalled pass ended on, with the last reason. The ledger's shape leaves it open, so a reader takes it only when it is one (`stopFinish`) and a malformed value never makes the ledger unreadable. */
  finish?: unknown;
  /** On a stall's `stop`: how its passes finished (`StallReasons`). The ledger's shape leaves it open, so a reader takes it only when it is one (`stopReasons`). */
  reasons?: unknown;
  /** On a `stop` that kept an active CI hold: why it was kept and the guarded release command (`stopCiHold`). */
  ciHold?: unknown;
}

/** Why a stop kept an active CI hold, and the one command that releases it. */
export interface StopCiHold {
  reason: string;
  command: string;
}

/** The longest kept-hold reason a stop event keeps. */
export const STOP_CI_HOLD_REASON_MAX = 512;

/** The longest release command a stop event keeps. */
export const STOP_CI_HOLD_COMMAND_MAX = 1024;

function isStopCiHold(v: unknown): v is StopCiHold {
  return (
    isRecord(v) &&
    typeof v.reason === "string" &&
    v.reason.length > 0 &&
    v.reason.length <= STOP_CI_HOLD_REASON_MAX &&
    !/[\r\n]/.test(v.reason) &&
    typeof v.command === "string" &&
    v.command.length > 0 &&
    v.command.length <= STOP_CI_HOLD_COMMAND_MAX &&
    !/[\r\n]/.test(v.command)
  );
}

/** Cut `text` to one line of at most `max` characters. */
function oneLineMax(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Normalize a kept CI-hold record for a stop event; `undefined` when empty or unusable. */
export function stopCiHoldOf(
  value: { reason: string; command: string } | null | undefined,
): StopCiHold | undefined {
  if (value === null || value === undefined) return undefined;
  const kept = {
    reason: oneLineMax(value.reason, STOP_CI_HOLD_REASON_MAX),
    command: oneLineMax(value.command, STOP_CI_HOLD_COMMAND_MAX),
  };
  return isStopCiHold(kept) ? kept : undefined;
}

/**
 * The kept CI-hold record of the drive's last stop, when it matches `exit`
 * (if given; `null` matches an unknown-exit stop) and reads as one; `null`
 * otherwise.
 */
export function stopCiHold(
  events: readonly DriveEvent[] | undefined,
  exit?: number | null,
): StopCiHold | null {
  const stop = lastStopEvent(events ?? []);
  if (stop === undefined) return null;
  if (exit !== undefined) {
    const expected = exit === null ? "unknown" : String(exit);
    if (stop.cause !== expected) return null;
  }
  return isStopCiHold(stop.ciHold) ? stop.ciHold : null;
}

/** The ledger summary's line for a stopped drive whose last stop kept a CI hold; `null` when none. */
function stopCiHoldSummary(
  events: readonly DriveEvent[] | undefined,
  driver: { state: string; exit?: number | null },
): string | null {
  const kept =
    driver.state === "stopped" ? stopCiHold(events, driver.exit ?? null) : null;
  if (kept === null) return null;
  return `CI hold kept: ${withoutMentions(kept.reason)} — release with \`${withoutMentions(kept.command)}\``;
}

/** One stalled pass's finish, as a stall's stop keeps it. */
export interface StallPassFinish {
  round: number;
  state: string;
  reason: string;
}

/** How a stall's passes finished: the last reasons they recorded, newest last, and how many of them recorded none. */
export interface StallReasons {
  last: StallPassFinish[];
  missing: number;
  passes: number;
}

/** How many recorded reasons a stall's stop keeps. */
const STALL_REASONS_KEPT = 3;

/** The longest reason a stall's stop keeps for one pass. */
export const STALL_REASON_MAX = 300;

function isStallPassFinish(v: unknown): v is StallPassFinish {
  return (
    isRecord(v) &&
    Number.isSafeInteger(v.round) &&
    typeof v.state === "string" &&
    /^[A-Z][A-Z_]*$/.test(v.state) &&
    typeof v.reason === "string" &&
    v.reason.length <= STALL_REASON_MAX
  );
}

/** Whether `v` is a tally a stall's stop may carry. */
function isStallReasons(v: unknown): v is StallReasons {
  return (
    isRecord(v) &&
    Array.isArray(v.last) &&
    v.last.length <= STALL_REASONS_KEPT &&
    v.last.every(isStallPassFinish) &&
    Number.isSafeInteger(v.missing) &&
    Number.isSafeInteger(v.passes) &&
    (v.missing as number) >= 0 &&
    (v.passes as number) >= (v.missing as number) + v.last.length &&
    (v.passes as number) > 0
  );
}

/** A reason on one line, cut to the kept length. */
function keptReason(reason: string): string {
  const line = reason.replace(/\s+/g, " ").trim();
  return line.length > STALL_REASON_MAX
    ? `${line.slice(0, STALL_REASON_MAX - 1)}…`
    : line;
}

/**
 * The tally a stall's stop keeps for its passes' finishes, oldest first and
 * `null` for a pass that recorded none; `undefined` when there were no passes.
 */
export function stallReasonsOf(
  finishes: readonly (StallPassFinish | null)[],
): StallReasons | undefined {
  if (finishes.length === 0) return undefined;
  const recorded = finishes.filter((f): f is StallPassFinish => f !== null);
  const kept = {
    last: recorded.slice(-STALL_REASONS_KEPT).map((f) => ({
      round: f.round,
      state: f.state,
      reason: keptReason(f.reason),
    })),
    missing: finishes.length - recorded.length,
    passes: finishes.length,
  };
  return isStallReasons(kept) ? kept : undefined;
}

/** The tally in words: "round 3 CI_HOLD_WAIT: …; 1 of 3 passes recorded no reason". */
export function stallReasonsLine(reasons: StallReasons): string {
  const named = reasons.last
    .map((f) => `round ${f.round} ${f.state}: ${f.reason}`)
    .join("; ");
  const missing =
    reasons.missing === 0
      ? "every pass recorded a reason"
      : `${reasons.missing} of ${reasons.passes} passes recorded no reason`;
  return named === ""
    ? `no pass recorded a reason (${missing})`
    : `${named}; ${missing}`;
}

/** The tally the drive's last stop recorded, when that stop is the one with `exit` and the tally reads as one; `null` otherwise. */
export function stopReasons(
  events: readonly DriveEvent[] | undefined,
  exit: number | null | undefined,
): StallReasons | null {
  const stop = lastStopEvent(events ?? []);
  if (exit === null || exit === undefined || stop?.cause !== String(exit))
    return null;
  return isStallReasons(stop.reasons) ? stop.reasons : null;
}

/** The ledger summary's line for a stopped drive whose last stop recorded its passes' reasons; `null` when there is none. */
export function stopReasonsSummary(
  events: readonly DriveEvent[] | undefined,
  driver: { state: string; exit?: number | null },
): string | null {
  const reasons =
    driver.state === "stopped" ? stopReasons(events, driver.exit) : null;
  if (reasons === null) return null;
  return `How the stalled passes finished: ${withoutMentions(stallReasonsLine(reasons))}`;
}

/** The finish a stall's passes shared (`round-finish.ts`'s `sharedFinish`). */
export interface StopFinish {
  state: string;
  reason: string;
}

/** The longest finish reason a stop event keeps. */
const STOP_FINISH_REASON_MAX = 1000;

/** Whether `v` is a finish a stop event may carry. */
function isStopFinish(v: unknown): v is StopFinish {
  return (
    isRecord(v) &&
    typeof v.state === "string" &&
    /^[A-Z][A-Z_]*$/.test(v.state) &&
    typeof v.reason === "string" &&
    v.reason.length <= STOP_FINISH_REASON_MAX
  );
}

/** The finish a stop event records, cut to the kept length; `undefined` for none. */
export function stopFinishOf(
  finish: { state: string; reason: string } | null | undefined,
): StopFinish | undefined {
  if (finish === null || finish === undefined) return undefined;
  const kept = {
    state: finish.state,
    reason:
      finish.reason.length > STOP_FINISH_REASON_MAX
        ? `${finish.reason.slice(0, STOP_FINISH_REASON_MAX - 1)}…`
        : finish.reason,
  };
  return isStopFinish(kept) ? kept : undefined;
}

/** The finish the drive's last stop recorded, when that stop is the one with `exit` and the finish reads as one; `null` otherwise. */
export function stopFinish(
  events: readonly DriveEvent[] | undefined,
  exit: number | null | undefined,
): StopFinish | null {
  const stop = lastStopEvent(events ?? []);
  if (exit === null || exit === undefined || stop?.cause !== String(exit))
    return null;
  return isStopFinish(stop.finish) ? stop.finish : null;
}

/**
 * The ledger summary's line for a stopped drive whose last stop recorded a
 * finish, a `@` in its reason kept from mentioning anyone where the forge
 * renders it; `null` when there is none.
 */
function stopFinishSummary(
  events: readonly DriveEvent[] | undefined,
  driver: { state: string; exit?: number | null },
): string | null {
  const finish =
    driver.state === "stopped" ? stopFinish(events, driver.exit) : null;
  if (finish === null) return null;
  return `Every stalled pass ended \`${finish.state}\`: ${withoutMentions(finish.reason)}`;
}

/** The summary lines for a stopped drive's last stop: how its passes finished, the reasons they recorded, and any kept CI hold. */
export function stopSummaries(
  events: readonly DriveEvent[] | undefined,
  driver: { state: string; exit?: number | null },
): string[] {
  return [
    stopFinishSummary(events, driver),
    stopReasonsSummary(events, driver),
    stopCiHoldSummary(events, driver),
  ].filter((s): s is string => s !== null);
}

/** `text` with each `@` that would mention a forge login or team broken by a zero-width space. */
function withoutMentions(text: string): string {
  return text.replace(/@(?=[A-Za-z0-9])/g, "@\u200B");
}

/** `event` with its stop details redacted as a report's are, and cut back to the kept length; details that do not read are dropped. */
export function redactedFinish(event: DriveEvent): DriveEvent {
  return redactedStopCiHold(redactedReasons(redactedStopFinish(event)));
}

function redactedStopCiHold(event: DriveEvent): DriveEvent {
  if (event.ciHold === undefined) return event;
  const { ciHold, ...rest } = event;
  const kept = isStopCiHold(ciHold)
    ? stopCiHoldOf({
        reason: redactReportText(ciHold.reason),
        command: redactReportText(ciHold.command),
      })
    : undefined;
  return kept === undefined ? rest : { ...rest, ciHold: kept };
}

function redactedStopFinish(event: DriveEvent): DriveEvent {
  if (event.finish === undefined) return event;
  const { finish, ...rest } = event;
  const kept = isStopFinish(finish)
    ? stopFinishOf({ ...finish, reason: redactReportText(finish.reason) })
    : undefined;
  return kept === undefined ? rest : { ...rest, finish: kept };
}

/** `event` with its stall tally's reasons redacted and cut back; a tally that does not read as one is dropped. */
function redactedReasons(event: DriveEvent): DriveEvent {
  if (event.reasons === undefined) return event;
  const { reasons, ...rest } = event;
  if (!isStallReasons(reasons)) return rest;
  const kept: StallReasons = {
    ...reasons,
    last: reasons.last.map((f) => ({
      ...f,
      reason: keptReason(redactReportText(f.reason)),
    })),
  };
  return isStallReasons(kept) ? { ...rest, reasons: kept } : rest;
}

/** What a ledger's `cut` names when its older stops' finish details were dropped. */
const OLDER_FINISH_DETAILS_CUT = "the older finish details";

/**
 * `ledger` with every finish but the newest stop's dropped, or `ledger` itself
 * when there is none to drop. The newest finish explains the current state;
 * older finish prose is history that can grow until the forge refuses the
 * whole ledger.
 */
export function withOlderFinishesCut<
  L extends { events?: readonly DriveEvent[]; cut: readonly string[] },
>(ledger: L): L {
  const events = ledger.events ?? [];
  const detailed = (event: DriveEvent) =>
    event.finish !== undefined ||
    event.reasons !== undefined ||
    event.ciHold !== undefined;
  const latest = events.findLastIndex(
    (event) => event.kind === "stop" && detailed(event),
  );
  if (!events.some((e, i) => i !== latest && detailed(e))) return ledger;
  return {
    ...ledger,
    events: events.map((event, index) => {
      if (index === latest || !detailed(event)) return event;
      const {
        finish: _finish,
        reasons: _reasons,
        ciHold: _ciHold,
        ...withoutFinish
      } = event;
      return withoutFinish;
    }),
    cut: [...ledger.cut, OLDER_FINISH_DETAILS_CUT],
  };
}

/** Whether `cause` is one of the causes of an event of `kind`. */
function isCause(kind: unknown, cause: unknown): boolean {
  if (kind === "stop")
    return typeof cause === "string" && /^(\d+|unknown)$/.test(cause);
  if (kind !== "restart" && kind !== "rearm") return false;
  const causes: readonly unknown[] = EVENT_CAUSES[kind];
  return causes.includes(cause);
}

/** Whether the optional field `value` of an event of `kind` is absent, or valid and on a `stop`. */
function stopOnly(kind: unknown, value: unknown, valid: boolean): boolean {
  return value === undefined || (valid && kind === "stop");
}

export function isDriveEvent(v: unknown): v is DriveEvent {
  return (
    isRecord(v) &&
    isCause(v.kind, v.cause) &&
    typeof v.at === "string" &&
    Number.isFinite(parseMs(v.at)) &&
    Number.isSafeInteger(v.round) &&
    (v.round as number) >= 0 &&
    stopOnly(
      v.kind,
      v.listingPages,
      Number.isSafeInteger(v.listingPages) && (v.listingPages as number) >= 0,
    ) &&
    stopOnly(v.kind, v.leftWork, typeof v.leftWork === "boolean") &&
    stopOnly(v.kind, v.tree, typeof v.tree === "string" && v.tree !== "") &&
    stopOnly(v.kind, v.finish, true) &&
    stopOnly(v.kind, v.reasons, true) &&
    stopOnly(v.kind, v.ciHold, true)
  );
}

/** The reset a stop recorded, when it is an instant; `undefined` for any other value. */
export function stopInstant(stop: DriveEvent | undefined): string | undefined {
  const until = stop?.until;
  return typeof until === "string" && Number.isFinite(parseMs(until))
    ? until
    : undefined;
}

export function isOptionalEvents(v: unknown): boolean {
  return v === undefined || (Array.isArray(v) && v.every(isDriveEvent));
}

/** How many events of `kind` there are, by cause. */
export function countByCause(
  events: readonly DriveEvent[],
  kind: EventKind,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of events)
    if (e.kind === kind) out[e.cause] = (out[e.cause] ?? 0) + 1;
  return out;
}

/**
 * The exit code the drive last stopped with; `null` when none is recorded,
 * or when its last stop's exit is unknown (a thrown refusal or a crash), so
 * an earlier run's exit never speaks for a later one.
 */
export function lastStop(events: readonly DriveEvent[]): number | null {
  const stop = lastStopEvent(events);
  return stop === undefined || stop.cause === "unknown"
    ? null
    : Number(stop.cause);
}

/** The drive's last `stop` event, if it recorded one. */
export function lastStopEvent(
  events: readonly DriveEvent[],
): DriveEvent | undefined {
  return events.findLast((e) => e.kind === "stop");
}

/** `record-event [PR]`: append one event, read as JSON on stdin (`{ "kind", "cause" }`, optional `"leftWork"` with `"tree"` on a measured stop, `"listingPages"` on a listing stop, `"until"` on a forge-rate-limit stop, and `"finish"` and `"reasons"` on a stall's stop). */
export async function recordEvent(
  store: StateStore,
  raw: string,
): Promise<number> {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    input = null;
  }
  if (!isRecord(input))
    fail(2, 'record-event reads one JSON object on stdin: {"kind", "cause"}');
  if (input.kind === "ci") return recordCiAction(store, input.cause);
  const hasReviewerHead =
    typeof input.reviewerHead === "string" &&
    /^[0-9a-f]{40}$/.test(input.reviewerHead);
  if (
    (input.reviewerHead !== undefined &&
      (input.kind !== "stop" || !hasReviewerHead)) ||
    (input.reviewerApp !== undefined &&
      (!hasReviewerHead ||
        typeof input.reviewerApp !== "string" ||
        !/^[a-z0-9-]+$/i.test(input.reviewerApp))) ||
    (input.reviewerGaveUp !== undefined &&
      (!hasReviewerHead || input.reviewerGaveUp !== true))
  )
    fail(
      2,
      "record-event: reviewer evidence requires a stop with its full head commit and optional app slug",
    );
  await store.update((s) => {
    const event = {
      at: currentIso(),
      round: s.rounds,
      kind: input.kind,
      cause: input.cause,
      ...(input.leftWork === undefined ? {} : { leftWork: input.leftWork }),
      ...(input.tree === undefined ? {} : { tree: input.tree }),
      ...(input.reviewerHead === undefined
        ? {}
        : { reviewerHead: input.reviewerHead }),
      ...(input.reviewerApp === undefined
        ? {}
        : { reviewerApp: input.reviewerApp }),
      ...(input.reviewerGaveUp === true ? { reviewerGaveUp: true } : {}),
      ...(input.listingPages === undefined
        ? {}
        : { listingPages: input.listingPages }),
      ...(input.until === undefined ? {} : { until: input.until }),
      ...(input.probe === undefined ? {} : { probe: input.probe }),
      ...(input.finish === undefined ? {} : { finish: input.finish }),
      ...(input.reasons === undefined ? {} : { reasons: input.reasons }),
      ...(input.ciHold === undefined ? {} : { ciHold: input.ciHold }),
    };
    if (
      !isDriveEvent(event) ||
      !stopOnly(
        event.kind,
        event.probe,
        probeStopOf(event.probe)?.code === Number(event.cause),
      )
    )
      fail(
        2,
        `record-event: kind restart (${EVENT_CAUSES.restart.join(", ")}), rearm (${EVENT_CAUSES.rearm.join(", ")}), ci (rerun: or repair: detail) or stop (the exit code)`,
      );
    return { ...s, events: [...(s.events ?? []), cleanStopEvent(event)] };
  });
  return 0;
}

/** Keep a probe report's reason and kept CI-hold record safe when the event comes from another writer. */
export function cleanStopEvent(event: DriveEvent): DriveEvent {
  let next = event;
  if (next.probe !== undefined) {
    const { probe, ...rest } = next;
    const clean = probeStopOf(probe);
    next =
      clean === null ||
      next.kind !== "stop" ||
      String(clean.code) !== next.cause
        ? rest
        : { ...rest, probe: clean };
  }
  if (next.ciHold !== undefined) {
    const { ciHold, ...rest } = next;
    const clean = isStopCiHold(ciHold) ? stopCiHoldOf(ciHold) : undefined;
    next =
      clean === undefined || next.kind !== "stop"
        ? rest
        : { ...rest, ciHold: clean };
  }
  return next;
}
