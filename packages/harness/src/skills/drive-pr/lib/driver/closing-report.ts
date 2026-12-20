/**
 * The closing report `drive.ts` writes when it stops (`closing-report/v1`,
 * `by: driver`; design/dispatched-sessions.md § The closing report). Most of
 * a drive's stops are decided by the driver after a pass has ended, so no
 * pass knows it is the last: each pass writes a round report instead
 * (`state/round-report.ts`), and the driver composes the run's report from
 * its own stop and the last of those.
 *
 * - `cause` and `suggested_next` are the terminal-state registry's `report`
 *   for the exit (`status/terminal-states.ts`); an exit the registry does
 *   not name has cause `unknown` and asks a person to investigate. A stall
 *   whose passes all ended `finish-round.ts` on the same state takes its
 *   cause from that state (`state/round-finish.ts`). A `QUOTA_PARKED` stop
 *   on a refused sign-in or credential (its park's window `unauthorized`)
 *   takes them from the park instead: cause `needs-person` and the sign-in
 *   step a person takes, never the usage-limit default's wait for a reset.
 * - A tool failure the failing step recorded as retry-safe (the probe's
 *   explicit field, `status/probe-stop.ts`) replaces the registry's
 *   person-owned step with the line-owned re-drive and carries the
 *   validated `retry_safe` signal, which the dispatcher's bounded re-arm
 *   requires; every other tool failure keeps the person-owned step.
 * - `concluded` is the stop's own text (`stop-text.ts`) followed by the
 *   `concluded` of the last round report of this launch, the stop's text
 *   first and the round's cut to the room left in the 600 characters; the
 *   stop's text alone is cut to the limit when it exceeds it, so the field
 *   always passes the check. Both parts are redacted before they are
 *   measured.
 * - A stop on a person's recorded answer to a circuit park
 *   (`driverRuntime.personStop`, exit `INDETERMINATE`) is no failure: its
 *   report names the park and the answer (`person_stop`), with cause
 *   `needs-person` and a next step that carries the answer out or arms the
 *   drive past the ceiling, never the registry's tool-failure entry. A
 *   failure the driver recorded with the same exit (`driverRuntime.stopProbe`)
 *   keeps its own report: a person's stop never hides one.
 * - A pass failure (`INDETERMINATE`) whose usage-limit scan was cut short
 *   before it found a wall (`driverRuntime.quotaScanTruncated`) says so in
 *   `concluded`, with cause `unknown` and a next step that looks for the
 *   notice first: a wall the scan did not reach is not a tool failure.
 * - `question` and `decision` come from the drive's own state, never from a
 *   round report: at a park (`HITL_PARKED`), the question and framed
 *   decision (`parked-decision/v1`) of the first parked item, the one the
 *   stop prints, whose text names how many more wait; a stop that parks
 *   nothing writes neither.
 *
 * A round report stamped with another launch, with a round other than
 * the last one this driver started a pass for, or written before that pass
 * started, is never read. The report is
 * written only when the dispatcher's wrapper named a file for it
 * (`shared/driver-report.ts`); a drive armed any other way writes none.
 */
import {
  type ClosingReport,
  type ReportCause,
  CLOSING_REPORT_SCHEMA,
  CONCLUDED_MAX,
  closingReportOf,
  type PersonStop,
  redactReportText,
  STEP_MAX,
} from "../../../../../../../plugin/shared/closing-report.ts";
import type { ParkedDecision } from "../../../../../../../plugin/shared/decisions/park.ts";
import {
  driverReportPath,
  writeDriverReport,
} from "../../../../../../../plugin/shared/driver-report.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { launchOf } from "../../../../../../../plugin/shared/launched-session.ts";
import type { ParkedItem } from "../state/park-frame.ts";
import { readRoundReport } from "../state/round-report.ts";
import type { DriveState } from "../state/schema.ts";
import {
  probeFailure,
  type ProbeFailure,
  type ProbeStop,
} from "../status/probe-stop.ts";
import { driveExitReport } from "../status/terminal-states.ts";
import { readDriveState } from "./rearm.ts";
import { driverRuntime } from "./runtime.ts";
import { finishCause, finishNext } from "../state/round-finish.ts";
import {
  exitOf,
  leadPark,
  oneLine,
  type StallFinish,
  stopText,
} from "./stop-text.ts";

/** What marks a text cut short. */
const ELLIPSIS = "…";
/** What joins the stop's text and the last round's conclusion. */
const ROUND_JOIN = " Last round: ";
/** The longest question a report holds (`shared/closing-report.ts`). */
const QUESTION_MAX = 1000;

function chars(text: string): number {
  return [...text].length;
}

/** `text` cut to at most `max` characters, the cut marked with an ellipsis. */
export function cutTo(text: string, max: number): string {
  if (chars(text) <= max) return text;
  if (max <= 0) return "";
  return `${[...text].slice(0, max - 1).join("")}${ELLIPSIS}`;
}

/**
 * The report's `concluded`: the stop's text, then the last round's
 * conclusion cut to the room left; the stop's text cut to the limit when it
 * alone exceeds it. Never longer than the check allows.
 */
export function composeConcluded(stop: string, round: string | null): string {
  const head = cutTo(stop, CONCLUDED_MAX);
  if (round === null || round.trim() === "") return head;
  const room = CONCLUDED_MAX - chars(head) - chars(ROUND_JOIN);
  if (room < 2) return head;
  return `${head}${ROUND_JOIN}${cutTo(oneLine(round), room)}`;
}

/** A parked item's reason as one question, when it is not one already. */
function asQuestion(item: ParkedItem): string {
  const reason = oneLine(redactReportText(item.reason));
  if (reason.endsWith("?") && chars(reason) <= QUESTION_MAX) return reason;
  const body = `What is the decision on ${item.kind} ${item.key}: ${reason.replace(/[\s.!?:;,]+$/, "")}`;
  return `${cutTo(body, QUESTION_MAX - 1)}?`;
}

/** The question and framed decision of the parked item a park's stop prints. */
function parkAsk(
  code: number,
  state: DriveState | null,
): { question: string; decision?: ParkedDecision } | null {
  if (code !== exitOf("HITL_PARKED")) return null;
  const first = leadPark(state);
  if (first === undefined) return null;
  const decision = first.decision;
  return decision === undefined
    ? { question: asQuestion(first) }
    : { question: decision.call.question, decision };
}

/** The report checked as `main`'s release `jig dispatch report` checks one, or `null` when the check refuses it. */
function checked(report: ClosingReport): ClosingReport | null {
  const done = closingReportOf(JSON.stringify(report));
  return done.ok ? done.value : null;
}

const failureCause = {
  read: "environment",
  quota: "environment",
  tool: "tool-failed",
} satisfies Record<ProbeFailure, ReportCause>;

/** The line-owned next step a retry-safe tool failure advertises. */
const RETRY_SAFE_NEXT = {
  step: "The line re-drives this retry-safe tool failure once for the current head.",
  owner: "line",
} as const;

/**
 * The signal a tool failure carries when the failing step itself recorded
 * it as retry-safe: the line-owned next step and the validated `retry_safe`
 * field, which the dispatcher's bounded re-arm requires. Every other tool
 * failure keeps the registry's person-owned step — a generic
 * classification cannot distinguish an ambiguous remote mutation from a
 * safe retry, and the Ready/CI-hold release failure and an uncaught driver
 * error never record the field.
 */
function applyRetrySafeStep(
  report: ClosingReport,
  failure: ProbeFailure | null,
  probe: ProbeStop | null,
): void {
  if (failure !== "tool" || probe?.retrySafe !== true) return;
  report.suggested_next = { ...RETRY_SAFE_NEXT };
  report.retry_safe = true;
}

/**
 * What a stop on a person's recorded answer to a circuit park reports: the
 * park and the answer (`person_stop`, which only the driver's own report
 * carries), cause `needs-person`, and a next step that carries out that
 * answer or arms the drive past the ceiling. The stop was chosen, not a
 * failure, so the registry's tool-failure cause and its step to read the
 * log for what failed never apply. Nothing for any other stop, or when the
 * driver recorded a failure with the same exit.
 */
function applyPersonStop(
  report: ClosingReport,
  pr: string,
  code: number,
): void {
  const stop = driverRuntime.personStop;
  if (
    code !== exitOf("INDETERMINATE") ||
    stop === null ||
    driverRuntime.stopProbe?.code === code
  )
    return;
  report.person_stop = {
    ...stop,
    choice: cutTo(redactReportText(stop.choice), STEP_MAX),
  };
  report.cause = "needs-person";
  report.suggested_next = {
    step: personStopStep(pr, stop),
    owner: "person",
    act: "Do",
  };
}

/**
 * The next step of a person's stop. It points at the person's comment, which
 * alone holds what a free answer or a note asks. The answer it names is cut
 * to the room the rest of the step leaves within the check's bound.
 */
function personStopStep(pr: string, stop: PersonStop): string {
  const step = (choice: string) =>
    `A person answered the ${stop.park} park with ${choice}, which keeps the drive stopped: carry out their \`answer ${stop.park}:\` comment on the pull request by hand. To drive it on instead, arm it past the ceiling with drive-pr's arm-drive.ts ${pr} --past-ceiling.`;
  const room = STEP_MAX - chars(step(""));
  return step(cutTo(oneLine(redactReportText(stop.choice)), room));
}

/**
 * What a `QUOTA_PARKED` stop on a refused sign-in or credential reports:
 * the park's window is `unauthorized`, and its closing report is
 * conditional on that window — a person signs the account in again (or
 * replaces the credential), rather than the line waiting out a reset that
 * never comes. `null` for any other stop, including a usage-limit park
 * with no state to read.
 */
function refusedCredentialReport(
  code: number,
  state: DriveState | null,
): { cause: ReportCause; next: ClosingReport["suggested_next"] } | null {
  if (
    code !== exitOf("QUOTA_PARKED") ||
    state?.quotaPark?.window !== "unauthorized"
  )
    return null;
  return {
    cause: "needs-person",
    next: {
      step: "Sign the account in again or replace its credential, then re-arm the drive; a session billing another account may re-arm it now.",
      owner: "person",
      act: "Do",
    },
  };
}

/**
 * The driver's closing report for pull request `pr`'s stop with exit
 * `code`, from the drive's state (`null` when it could not be read) and the
 * last round report of this launch (`null` when there is none). It always
 * passes the check: a framed decision the check refuses leaves the question
 * alone, and a question it refuses leaves the stop's own fields.
 */
export function composeDriverReport(input: {
  pr: string;
  code: number;
  state: DriveState | null;
  round: ClosingReport | null;
  stall?: StallFinish | null;
}): ClosingReport {
  const { pr, code, state, round } = input;
  const stall = code === exitOf("STALLED") ? (input.stall ?? null) : null;
  const named = driveExitReport(code);
  const probe = driverRuntime.stopProbe;
  const failure = probe?.code === code ? probeFailure(probe) : null;
  const unscanned = failure === null ? unscannedWall(code) : null;
  const stop = redactReportText(
    `${stopText(pr, code, state, stall)}${unscanned === null ? "" : unscanned.note}`,
  );
  const cause =
    failure !== null
      ? failureCause[failure]
      : named === null || unscanned !== null
        ? "unknown"
        : stall !== null
          ? finishCause(stall.state)
          : named.report.cause;
  const concluded = composeConcluded(
    stop,
    round === null ? null : redactReportText(round.concluded),
  );
  const base = baseDriverReport(
    pr,
    concluded,
    named,
    cause,
    stall === null ? null : finishNext(stall.state),
    // A refused sign-in's cause and next step are the park's, not the
    // registry's usage-limit default: the account needs a person, which the
    // `usage-limit` cause and its wait-for-the-reset step would both hide.
    refusedCredentialReport(code, state),
  );
  applyRetrySafeStep(base, failure, probe);
  if (unscanned !== null) base.suggested_next = unscanned.next;
  applyPersonStop(base, pr, code);
  const ask = parkAsk(code, state);
  return checkedDriverReport(base, ask, state, stop);
}

/**
 * What a pass failure adds when its usage-limit scan was cut short
 * (`driverRuntime.quotaScanTruncated`): a note for the stop's line and a next
 * step that looks for the notice first. `null` for any other stop.
 */
function unscannedWall(
  code: number,
): { note: string; next: ClosingReport["suggested_next"] } | null {
  const vendors = driverRuntime.quotaScanTruncated;
  if (code !== exitOf("INDETERMINATE") || vendors.length === 0) return null;
  return {
    note: `; the usage-limit scan of the pass's ${[...new Set(vendors)].join(" and ")} transcripts was cut short before it found a wall, so a usage limit may have stopped the pass`,
    next: {
      step: "Look for a usage-limit notice in the failed pass's transcript before re-arming: if there is one, re-arm after its reset or on another account.",
      owner: "person",
      act: "Investigate",
    },
  };
}

function baseDriverReport(
  pr: string,
  concluded: string,
  named: ReturnType<typeof driveExitReport>,
  cause: ReportCause | undefined,
  stallNext: ClosingReport["suggested_next"] | null,
  refusal: {
    cause: ReportCause;
    next: ClosingReport["suggested_next"];
  } | null = null,
): ClosingReport {
  return {
    schema: CLOSING_REPORT_SCHEMA,
    concluded,
    suggested_next:
      stallNext !== null
        ? { ...stallNext }
        : refusal !== null
          ? { ...refusal.next }
          : named === null
            ? {
                step: "Read the drive's log for how it ended, then re-arm the drive.",
                owner: "person",
                act: "Investigate",
              }
            : { ...named.report.next },
    ...(refusal !== null
      ? { cause: refusal.cause }
      : cause === undefined
        ? {}
        : { cause }),
    evidence: [`pr:#${pr}`],
  };
}

function checkedDriverReport(
  base: ClosingReport,
  ask: ReturnType<typeof parkAsk>,
  state: DriveState | null,
  stop: string,
): ClosingReport {
  const tries: ClosingReport[] =
    ask === null
      ? [base]
      : [
          { ...base, ...ask },
          { ...base, question: asQuestion(leadPark(state) as ParkedItem) },
          base,
        ];
  for (const report of tries) {
    const kept = checked(report);
    if (kept !== null) return kept;
  }
  return {
    schema: CLOSING_REPORT_SCHEMA,
    concluded: cutTo(stop, CONCLUDED_MAX),
    suggested_next: base.suggested_next,
    ...(base.cause === undefined ? {} : { cause: base.cause }),
  };
}

/**
 * Write the driver's closing report for pull request `pr`'s stop with exit
 * `code` to the file the dispatcher's wrapper named, best effort: nothing
 * when no wrapper named one, and a report that cannot be written is one line
 * on the driver's output, never a change to its exit. `stateDir` is the
 * drive's state directory, where the round report is kept; empty when the
 * drive stopped before it was resolved. `stopped` is the state read at the
 * stop while the driver held its locks; without it the state is read now.
 */
export async function writeClosingReport(
  pr: string,
  code: number,
  stateDir: string,
  env: Record<string, string | undefined> = process.env,
  stopped?: { state: DriveState | null },
): Promise<void> {
  const path = driverReportPath(env);
  const launch = launchOf(env);
  if (path === null || launch === null) return;
  try {
    const state =
      stopped !== undefined
        ? stopped.state
        : await readDriveState(pr).catch((error: unknown) => {
            swallow(error, "the drive state could not be read for its report");
            return null;
          });
    const roundNumber = driverRuntime.passRound;
    const round =
      stateDir === "" || roundNumber === null
        ? null
        : readRoundReport(
            stateDir,
            pr,
            launch,
            roundNumber,
            driverRuntime.passStartedAt,
          );
    writeDriverReport(
      path,
      launch,
      composeDriverReport({
        pr,
        code,
        state,
        round,
        stall: driverRuntime.stallFinish,
      }),
      driverRuntime.passRound !== null && driverRuntime.incompletePasses === 0,
      driverRuntime.passModel,
    );
  } catch (error) {
    console.error(
      `drive.ts: the closing report was not written (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}
