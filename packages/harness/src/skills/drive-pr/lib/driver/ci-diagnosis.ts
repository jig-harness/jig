/** Escalate a spent exact-head repair budget to one diagnosing pass. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { redactReportText } from "../../../../shared/closing-report.ts";
import { readBoundedText } from "../../../../shared/driver-report.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { shapeOfKey } from "../../../../../../../plugin/shared/tracker/keys.ts";
import { isGitSha } from "../../../../../../../plugin/shared/drive/cli.ts";
import { readPrSnapshot } from "../ci-hold-state.ts";
import {
  diagnosisPrefix,
  diagnosisSkippedPrefix,
  diagnosisStartedPrefix,
  lastDiagnosisAt,
  parkKeySurvivesStorage,
  parkTag,
  splitParkTag,
} from "../state/ci-actions.ts";
import { DRIVE_EXIT } from "../status/terminal-states.ts";
import { recordCiAttempt } from "./ci-attempt-record.ts";
import { afterTakeover, repairCommand } from "./ci-repair-pass.ts";
import { stopFinalCi } from "./failure-stop.ts";
import { mirrorNow } from "./ledger.ts";
import { readDriveState, rearmPass } from "./rearm.ts";
import { type RepairCi, runRepairPass } from "./repair.ts";
import { handleRepairProviderWall } from "./review-quota.ts";
import type { DriveRoundContext } from "./round-context.ts";
import { driverRuntime } from "./runtime.ts";
import { CI_REPAIR_SPENT_EXIT, type RepairDispatch } from "./settings.ts";
import {
  namedThreads,
  readStandDown,
  type StandDownRead,
} from "./stand-down-read.ts";
import type { DriveState } from "../state/schema.ts";

const REPORT_BYTES = 4096;
const DIAGNOSIS_CHARS = 400;
const PARK_KEY_CHARS = 200;
/** A stand-down receipt: the threads the pass's gate counted open, when it named them. */
export interface StandDown {
  standDown: true;
  threads: string[];
  /** The driver's own read of the head, taken once the pass ended. */
  read?: StandDownRead;
}

export type DiagnosisReport =
  | { staleHead: true }
  | StandDown
  | {
      diagnosis: string;
      issue: string | undefined;
      parked: string | undefined;
      pushedHead: string | undefined;
    };

/** A park key as `drive-state.ts park` accepts one, bounded for the receipt. */
function isParkKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    value.length <= PARK_KEY_CHARS &&
    !/[\n\r]/.test(value) &&
    parkKeySurvivesStorage(value)
  );
}

/** A one-key marker report such as `{"staleHead": true}`. */
const isMarker = (value: unknown, key: string): boolean =>
  isRecord(value) && value[key] === true && Object.keys(value).length === 1;

/** At most this many thread ids are kept from a stand-down receipt. */
const STAND_DOWN_THREADS = 20;
const THREAD_ID = /^[A-Za-z0-9_=-]{1,100}$/;

const isThreadId = (id: unknown): id is string =>
  typeof id === "string" && THREAD_ID.test(id);

/**
 * `{"standDown": true}`, optionally with `"threads"`: the open thread ids the
 * pass's gate counted (`work.unresolvedThreadKeys`), so a stop over a
 * disagreement can name them. The first well-formed ids are kept and the
 * rest dropped, so a long or untidy list never voids the stand-down; any
 * other key makes the receipt unreadable.
 */
function standDownOf(value: unknown): StandDown | null {
  if (!isRecord(value) || value.standDown !== true) return null;
  const keys = Object.keys(value);
  if (keys.some((key) => key !== "standDown" && key !== "threads")) return null;
  const listed: unknown[] = Array.isArray(value.threads) ? value.threads : [];
  const threads = listed.filter(isThreadId).slice(0, STAND_DOWN_THREADS);
  return { standDown: true, threads };
}

/** Whether a receipt names exactly one well-formed issue or park key. */
function namesIssueOrPark(value: Record<string, unknown>): boolean {
  if ((value.issue === undefined) === (value.parked === undefined))
    return false;
  if (value.issue !== undefined)
    return (
      typeof value.issue === "string" &&
      value.issue.length <= 80 &&
      shapeOfKey(value.issue) !== null
    );
  return isParkKey(value.parked);
}

/** The full receipt: a diagnosis, its issue or park, and an optional pushed head. */
function fullReport(value: unknown): DiagnosisReport | null {
  if (
    !isRecord(value) ||
    typeof value.diagnosis !== "string" ||
    !namesIssueOrPark(value) ||
    (value.pushedHead !== undefined &&
      (typeof value.pushedHead !== "string" || !isGitSha(value.pushedHead)))
  )
    return null;
  const diagnosis = redactReportText(value.diagnosis)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, DIAGNOSIS_CHARS);
  return diagnosis === ""
    ? null
    : {
        diagnosis,
        issue: value.issue as string | undefined,
        parked: value.parked as string | undefined,
        pushedHead: value.pushedHead,
      };
}

/** The report supplied by this pass, bounded and read from a regular file. */
export function readDiagnosis(path: string): DiagnosisReport | null {
  try {
    const text = readBoundedText(path, REPORT_BYTES);
    const value: unknown = text === null ? null : JSON.parse(text);
    if (isMarker(value, "staleHead")) return { staleHead: true };
    const standDown = standDownOf(value);
    if (standDown !== null) return standDown;
    return fullReport(value);
  } catch (error) {
    swallow(error, "the CI diagnosis report is missing or unreadable");
    return null;
  }
}

const STOOD_DOWN = "the pass stood down: its gate no longer matched the task";
const STOOD_DOWN_FOR_REVIEW =
  "the pass stood down for open review work the driver's read confirms";
/** Stand-downs one head may take before the drive stops instead of redispatching. */
const STAND_DOWN_LIMIT = 2;

/**
 * The count leads the free-form detail, right after the receipt's own prefix,
 * so the detail's 1024-character bound can never cut it and no check name
 * after it can imitate it.
 */
const STAND_DOWN_COUNT = /^\[stood down (\d+)x\] /;
const standDownTag = (n: number) => (n > 0 ? `[stood down ${n}x] ` : "");

/** A skipped receipt for `head` that keeps the stand-downs already taken. */
async function recordSkipped(
  pr: string,
  head: string,
  text: string,
  taken?: number,
): Promise<boolean> {
  const count = taken ?? (await standDownsAt(pr, head));
  if (count === null) return false;
  return await recordCiAttempt(
    pr,
    "repair",
    `${diagnosisSkippedPrefix(head)}${standDownTag(count)}${text}`,
  );
}

/**
 * Stand-downs already taken on `head`. Only the latest receipt per head is
 * kept, so the count rides in that receipt and each reservation carries it on.
 */
async function standDownsAt(pr: string, head: string): Promise<number | null> {
  const state = await readDriveState(pr, true);
  if (state === null) return null;
  const last = lastDiagnosisAt(state.ciActions ?? [], head);
  const prefix = last?.detail.startsWith(diagnosisSkippedPrefix(head))
    ? diagnosisSkippedPrefix(head)
    : diagnosisStartedPrefix(head);
  const rest = (last?.detail ?? "").slice(prefix.length);
  return Number(STAND_DOWN_COUNT.exec(rest)?.[1] ?? 0);
}

const INCOMPLETE =
  "The diagnosing repair report must contain a diagnosis and either a tracker issue key or an open park key.";
const PROVIDER_WALL_SKIP = "the diagnosing pass stopped at a provider wall";

/** A receipt the driver accepted, a refused one, or a report of a moved head. */
export type Receipt =
  | { text: string; pushedHead: string | undefined; parked: boolean }
  | { refused: string }
  | { staleHead: true }
  | StandDown;

/**
 * Judge the pass's receipt against the current parked set. A park can be
 * recorded before the diagnosis and still block the repair. `readState`
 * reads the drive state, `drive-state.ts get` by default.
 */
export async function judgeReceipt(
  pr: string,
  answer: DiagnosisReport | null,
  readState: (pr: string) => Promise<DriveState | null> = (p) =>
    readDriveState(p, true),
): Promise<Receipt> {
  if (answer === null) return { refused: INCOMPLETE };
  if ("staleHead" in answer || "standDown" in answer) return answer;
  const { diagnosis, pushedHead } = answer;
  if (answer.issue !== undefined)
    return {
      text: `issue ${answer.issue}. ${diagnosis}`,
      pushedHead,
      parked: false,
    };
  const state = await readState(pr);
  if (state === null)
    return {
      refused:
        "The diagnosing repair report names an open park, but the drive state could not be read to verify it.",
    };
  const park = state.parked.find((p) => p.key === answer.parked);
  // Every stored park is handed back to a person, a resolved thread's
  // included: the re-arm settles it, so the receipt accepts any park held.
  if (park !== undefined)
    return {
      text: `${parkTag(answer.parked ?? "")}no issue filed (parked for a person). ${diagnosis}`,
      pushedHead,
      parked: true,
    };
  return {
    refused: `The diagnosing repair report names park ${redactReportText(answer.parked ?? "")}, but that key is not open in the drive's parked set.`,
  };
}

async function reportOutcome(
  pr: string,
  head: string,
  detail: string,
): Promise<boolean> {
  console.error(`  CI diagnosis on head ${head}: ${detail}`);
  return await recordCiAttempt(
    pr,
    "repair",
    `${diagnosisPrefix(head)}${detail}`,
  );
}

/** Records a diagnosis outcome on the drive's CI actions; `false` when it could not. */
type RecordOutcome = (
  pr: string,
  head: string,
  detail: string,
) => Promise<boolean>;

async function stopWithDiagnosis(
  pr: string,
  head: string,
  detail: string,
  record: RecordOutcome = reportOutcome,
): Promise<number> {
  return (await record(pr, head, detail))
    ? CI_REPAIR_SPENT_EXIT
    : // Leaving the started reservation in place makes a re-drive read the
      // diagnosis as interrupted instead of reconstructing this outcome, so a
      // failed write stops for a person rather than advertising retry-safe.
      stopFinalCi("record CI diagnosis", detail, "tool");
}

/**
 * The stop a head already diagnosed owes before another repair, or `null`
 * when a repair may run on it. `readState` reads the drive state
 * (`drive-state.ts get` by default) and `record` keeps the outcome.
 */
export async function diagnosedHeadStop(
  context: Pick<DriveRoundContext, "pr">,
  head: string,
  readState: (pr: string) => Promise<DriveState | null> = (p) =>
    readDriveState(p, true),
  record: RecordOutcome = reportOutcome,
): Promise<number | null> {
  const prior = await readState(context.pr);
  if (prior === null)
    return stopFinalCi(
      "read CI diagnosis",
      "could not read drive state",
      "read",
    );
  const previous = lastDiagnosisAt(prior.ciActions ?? [], head);
  if (
    previous === undefined ||
    previous.detail.startsWith(diagnosisSkippedPrefix(head))
  )
    return null;
  if (previous.detail.startsWith(diagnosisStartedPrefix(head)))
    return await stopWithDiagnosis(
      context.pr,
      head,
      "The diagnosing repair was interrupted before it recorded its report.",
      record,
    );
  const recorded = previous.detail.slice(diagnosisPrefix(head).length);
  // A diagnosis that handed the head to a person ends with that park: once
  // an answer has removed it, the repair they decided is owed on this head.
  const { key } = splitParkTag(recorded);
  if (key !== null && !prior.parked.some((p) => p.key === key)) return null;
  return await stopWithDiagnosis(context.pr, head, recorded, record);
}

/**
 * Reserve the one diagnosis this head is allowed, before spawning, so a crash
 * cannot repeat the pass; `false` when the reservation could not be recorded
 * and published.
 */
async function reserveDiagnosis(
  pr: string,
  head: string,
  names: string,
): Promise<boolean> {
  const stoodDown = await standDownsAt(pr, head);
  if (stoodDown === null) return false;
  const marked = await recordCiAttempt(
    pr,
    "repair",
    `${diagnosisStartedPrefix(head)}${standDownTag(stoodDown)}CI-repair budget spent for ${names}`,
  );
  if (!marked) return false;
  const mirrored = await mirrorNow(pr, true);
  if (mirrored === 0) return true;
  console.error(
    `Could not publish the CI diagnosis reservation (exit ${mirrored}).`,
  );
  await recordSkipped(
    pr,
    head,
    "the reservation could not be published before dispatch",
    stoodDown,
  );
  return false;
}

export async function diagnoseCi(
  context: DriveRoundContext,
  head: string,
  names: string,
  channel: RepairCi,
): Promise<number | "continue"> {
  const dir = mkdtempSync(join(tmpdir(), "jig-ci-diagnosis-"));
  const report = join(dir, "report.json");
  try {
    if (!(await reserveDiagnosis(context.pr, head, names)))
      return stopFinalCi(
        "reserve CI diagnosis",
        `could not record and publish the reservation for ${names}`,
        "tool",
      );
    console.error(
      `  Running diagnosing CI repair on head ${head} for ${names}.`,
    );
    const agent = repairCommand(context);
    if (typeof agent === "number") return agent;
    const result = await runRepairPass(
      agent,
      context.held,
      "ci-diagnose",
      names,
      context.mailboxCheckpoint,
      { ...channel, diagnosisReport: report, diagnosisHead: head },
      undefined,
      undefined,
      rearmPass(context),
    );
    if (driverRuntime.compromised !== "") return await afterTakeover(context);
    if (!result.dispatched) {
      const recorded = await recordSkipped(
        context.pr,
        head,
        "the pass was not dispatched",
      );
      if (!recorded && result.resumed)
        return stopFinalCi(
          "record CI diagnosis",
          "could not record the skipped pass",
          "tool",
        );
      return result.resumed ? "continue" : result.code;
    }
    const receipt = await judgeReceipt(context.pr, readDiagnosis(report));
    // A stand-down is judged against the driver's own read of the head, taken
    // with the round gate's view, before anything is recorded for it.
    if ("standDown" in receipt && result.timedOut !== true)
      receipt.read = await readStandDown(context, head);
    return await settleDiagnosis(context, head, result, receipt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The mailbox stopped the drive while the diagnosing pass ran: keep what it left. */
async function settleMailboxExit(
  pr: string,
  head: string,
  exit: number,
  receipt: Receipt,
  providerWall: boolean,
): Promise<number> {
  if ("standDown" in receipt) {
    const taken = await standDownsAt(pr, head);
    // A stand-down the driver's read confirms is not counted against the head.
    const counted = receipt.read?.reviewWork === true ? 0 : 1;
    if (taken !== null)
      await recordSkipped(pr, head, STOOD_DOWN, taken + counted);
    return exit;
  }
  if ("text" in receipt) {
    const recorded = await reportOutcome(
      pr,
      head,
      `${receipt.text} The diagnosing pass completed before the mailbox stopped the drive.`,
    );
    if (!recorded)
      console.error(
        `  The drive could not save the completed CI diagnosis on head ${head}. The receipt is in the driver log above.`,
      );
    return exit;
  }
  if (providerWall && !(await recordSkipped(pr, head, PROVIDER_WALL_SKIP)))
    console.error(
      `  The drive could not release the CI diagnosis reservation on head ${head} after the provider wall.`,
    );
  return exit;
}

/** The next step when the pass ended without a diagnosis. */
async function settleUndiagnosed(
  pr: string,
  head: string,
  code: number,
  receipt: Exclude<Receipt, { text: string }>,
): Promise<number | "continue"> {
  if ("refused" in receipt)
    return await stopWithDiagnosis(pr, head, receipt.refused);
  // A stand-down is settled by what the driver's read finds, whatever the
  // pass's exit: a pass that stood down and then exited nonzero still left a
  // head with nothing diagnosed on it.
  if ("standDown" in receipt) return await standDownOutcome(pr, head, receipt);
  return code === 0
    ? await staleHeadOutcome(pr, head)
    : await stopWithDiagnosis(pr, head, INCOMPLETE);
}

/** Keep a completed diagnosis and verify any replacement head it reports. */
async function settleAcceptedDiagnosis(
  pr: string,
  head: string,
  code: number,
  receipt: Extract<Receipt, { text: string }>,
): Promise<number | "continue"> {
  const replaced =
    receipt.pushedHead !== undefined && receipt.pushedHead !== head;
  if (code !== 0 && !replaced) {
    const detail = `${receipt.text} (pass exit ${code}; no replacement head pushed)`;
    if (!receipt.parked) return await stopWithDiagnosis(pr, head, detail);
    // The decision the receipt names stays open: hand it back, not a failure.
    return (await reportOutcome(pr, head, detail))
      ? DRIVE_EXIT.HITL_PARKED
      : stopFinalCi("record CI diagnosis park", detail, "tool");
  }
  const note = code === 0 ? "" : ` (pass exit ${code})`;
  return await pushedHeadOutcome(pr, head, receipt, note);
}

/** A permission stop keeps a completed diagnosis, or releases its reservation for a re-arm. */
async function settleInterruptedDiagnosis(
  pr: string,
  head: string,
  exit: number,
  receipt: Receipt,
): Promise<number> {
  if ("text" in receipt) {
    const outcome = await pushedHeadOutcome(
      pr,
      head,
      receipt,
      " (pass stopped on a tool permission)",
    );
    // A park the receipt names is a person's decision: `pushedHeadOutcome`
    // returns it even when the pass also pushed. Everything else on a
    // permission stop stays re-armable, so the interrupted pass is retried.
    return outcome === "continue" || outcome === CI_REPAIR_SPENT_EXIT
      ? exit
      : outcome;
  }
  const reason = "the diagnosing pass stopped on a tool permission";
  return (await recordSkipped(pr, head, reason))
    ? exit
    : stopFinalCi("release CI diagnosis reservation", reason, "tool");
}

/**
 * The stop a deadline owes before the receipt is read: a kill that could not
 * be witnessed, or a stand-down from a pass that hit its deadline. `null` when
 * neither applies.
 */
async function settleDeadline(
  result: {
    timedOut?: boolean;
    unwitnessed?: boolean;
    postPassMailboxExit: number | null;
    postPassStop?: number;
  },
  receipt: Receipt,
): Promise<number | null> {
  // A deadline whose kill could not be witnessed leaves a descendant that may
  // still run with the drive's locks dropped: whatever the receipt says, the
  // drive stops, and never retry-safe, since only a person can confirm the
  // process tree is gone.
  if (result.unwitnessed === true)
    return stopFinalCi(
      "read CI diagnosis",
      "the diagnosing pass reached its deadline and its termination could not be witnessed; confirm its process tree is gone before re-arming",
      "tool",
    );
  // A pass that hit its deadline may have left a descendant running with the
  // drive's locks released, so its stand-down never dispatches another round.
  if (
    result.timedOut === true &&
    result.postPassMailboxExit === null &&
    result.postPassStop === undefined &&
    "standDown" in receipt
  )
    return stopFinalCi(
      "read CI diagnosis",
      "the diagnosing pass reached its deadline after standing down",
      "tool",
      true,
    );
  return null;
}

/** The drive's next step once the diagnosing pass ran and left `receipt`. */
async function settleDiagnosis(
  context: DriveRoundContext,
  head: string,
  result: Extract<RepairDispatch, { dispatched: true }>,
  receipt: Receipt,
): Promise<number | "continue"> {
  const { pr } = context;
  const atDeadline = await settleDeadline(result, receipt);
  if (atDeadline !== null) return atDeadline;
  if (result.postPassMailboxExit !== null)
    return await settleMailboxExit(
      pr,
      head,
      result.postPassMailboxExit,
      receipt,
      result.providerWall != null,
    );
  if (result.code === 5) return 5;
  if (result.postPassStop !== undefined)
    return await settleInterruptedDiagnosis(
      pr,
      head,
      result.postPassStop,
      receipt,
    );
  if ("text" in receipt)
    return await settleAcceptedDiagnosis(pr, head, result.code, receipt);
  if (result.providerWall == null)
    return await settleUndiagnosed(pr, head, result.code, receipt);

  // Release the unfinished reservation before parking so a re-arm can try again.
  if (!(await recordSkipped(pr, head, PROVIDER_WALL_SKIP)))
    return stopFinalCi(
      "release CI diagnosis reservation",
      PROVIDER_WALL_SKIP,
      "tool",
    );
  return await handleRepairProviderWall(
    result.providerWall,
    context,
    result.providerIdentity,
  );
}

/**
 * The pass's fresh gate no longer matched the dispatched task: release the
 * reservation without spending the head's diagnosis.
 *
 * When the driver's own read finds the open review work too (`ROUND_READY`
 * on this head), the stand-down is not counted against the head: the
 * driver's next gate dispatches the review round. When the driver's read
 * does not (the two reads disagree over a thread), the stand-down counts,
 * and at the limit the drive stops saying the reads disagree and naming the
 * threads the pass reported.
 */
async function standDownOutcome(
  pr: string,
  head: string,
  receipt: StandDown,
): Promise<number | "continue"> {
  const { read } = receipt;
  const earlier = await standDownsAt(pr, head);
  if (earlier === null)
    return stopFinalCi(
      "read CI diagnosis attempts",
      "could not read drive state",
      "read",
    );
  if (read?.reviewWork === true) {
    console.error(
      `  The diagnosing pass stood down on head ${head} for open review work the driver's read confirms (threads: ${namedThreads(read.threads)}); the head's diagnosis stays unspent and the next round is a review round.`,
    );
    const recorded = await recordSkipped(
      pr,
      head,
      STOOD_DOWN_FOR_REVIEW,
      earlier,
    );
    return recorded
      ? "continue"
      : stopFinalCi("record CI diagnosis", STOOD_DOWN_FOR_REVIEW, "tool");
  }
  const disagreement = `its gate read open review work (threads: ${namedThreads(receipt.threads)}) that the driver's read (${read?.state ?? "not taken"}) does not count`;
  if (earlier + 1 >= STAND_DOWN_LIMIT)
    return await stopWithDiagnosis(
      pr,
      head,
      `The diagnosing pass stood down ${earlier + 1} times on this head without diagnosing it: ${disagreement}.`,
    );
  const recorded = await recordSkipped(
    pr,
    head,
    `${STOOD_DOWN}; ${disagreement}`,
    earlier + 1,
  );
  return recorded
    ? "continue"
    : stopFinalCi("record CI diagnosis", STOOD_DOWN, "tool");
}

/** The pass reported that the pull request left the failing head. */
async function staleHeadOutcome(
  pr: string,
  head: string,
): Promise<number | "continue"> {
  const current = await readPrSnapshot(pr, null);
  if (current.ok && current.value.state !== "OPEN") return 5;
  if (current.ok && current.value.head !== head) {
    const recorded = await recordSkipped(
      pr,
      head,
      `the pull request moved to ${current.value.head}`,
    );
    return recorded
      ? "continue"
      : stopFinalCi(
          "record CI diagnosis",
          `could not record the move to ${current.value.head}`,
          "tool",
        );
  }
  return await stopWithDiagnosis(
    pr,
    head,
    current.ok
      ? "The diagnosing pass reported a changed head, but the forge still reports the failing head."
      : `The diagnosing pass reported a changed head that could not be verified: ${redactReportText(current.failure.reason)}`,
  );
}

/** What the forge says of the pass's reported push. */
function pushedOutcomeText(
  current: Awaited<ReturnType<typeof readPrSnapshot>>,
  pushedHead: string,
  verified: boolean,
): string {
  if (!current.ok)
    return `The pushed head could not be verified: ${current.failure.reason}`;
  return verified
    ? `The pull request moved to ${pushedHead}.`
    : `The pull request is at ${current.value.head}, but the pass reported a push to ${pushedHead}.`;
}

/** Record the accepted diagnosis beside what the forge says of its push. */
async function pushedHeadOutcome(
  pr: string,
  head: string,
  receipt: Extract<Receipt, { text: string }>,
  passNote = "",
): Promise<number | "continue"> {
  const { pushedHead, parked } = receipt;
  const diagnosis = `${receipt.text}${passNote}`;
  const exit = parked ? DRIVE_EXIT.HITL_PARKED : CI_REPAIR_SPENT_EXIT;
  if (pushedHead === undefined || pushedHead === head) {
    const recorded = await reportOutcome(
      pr,
      head,
      `${diagnosis} The pass reported no replacement head pushed.`,
    );
    return recorded
      ? exit
      : stopFinalCi(
          "record CI diagnosis",
          "could not record the pass's report of no replacement head",
          "tool",
        );
  }
  const current = await readPrSnapshot(pr, null);
  const verified = current.ok && current.value.head === pushedHead;
  const outcome = pushedOutcomeText(current, pushedHead, verified);
  const recorded = await reportOutcome(
    pr,
    head,
    `${diagnosis} ${redactReportText(outcome)}`,
  );
  if (current.ok && current.value.state !== "OPEN") return 5;
  if (!recorded) return stopFinalCi("record CI diagnosis", outcome, "tool");
  // An open park outranks a verified push: the decision the receipt names is
  // still a person's to make.
  return verified && !parked ? "continue" : exit;
}
