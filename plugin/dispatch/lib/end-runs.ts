/**
 * The tick's part in ending what a run left: on a tick with `--apply`, each
 * launch record that ended, its exit recorded or its wrapper gone without
 * one, is handed to the session runtime's `endRun` once, and the record
 * keeps when (`runEndedAt`), so a later tick does not ask again. On Orca
 * that closes the run tab recorded for the launch by the run-tab idle
 * checks, so a terminal someone typed into stays.
 *
 * A wrapper that recorded its exit closes its own tab, and its tab's record
 * goes with it, so the runtime finds nothing left; the call is for a run
 * whose wrapper died, before or after the stage's exit was recorded. A
 * record whose exit is younger than `SETTLE_MS` waits for a later tick, so
 * the wrapper's own closer goes first. A runtime that throws instead of
 * answering leaves the record unmarked, so a later tick asks again; one
 * that answers is not asked again, whatever it left, which `jig gc`'s
 * collection then closes once idle. A report changes nothing a run left:
 * a tick without `--apply` asks nothing, and marks nothing.
 */
import { failureText } from "../../shared/failure-text.ts";
import { type ReadRecord, targetOf, writeRecord } from "./launches.ts";
import { hasEnded, insertRow } from "./log.ts";
import { inTransaction, stateDb } from "./state.ts";
import type { EndedRun, RuntimeReceipt } from "./runtime/port.ts";
import type { EndRunOutcome } from "./types.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";

/** How long after a recorded exit the wrapper's own closer has to close its tab before the tick asks. */
export const SETTLE_MS = 60_000;

/**
 * A runtime's `endRun` within the time the tick has left: `null` once that
 * time is spent, which asks nothing and leaves the record for a later tick.
 */
export type EndRun = (run: EndedRun) => Promise<RuntimeReceipt> | null;

/** Whether the tick asks the runtime to end `r`'s run now. */
function due(r: ReadRecord, nowMs: number): boolean {
  if (!hasEnded(r) || r.record.runEndedAt !== undefined) return false;
  if (r.state.kind !== "ended") return true;
  const at = parseMs(r.state.exit.at);
  return !Number.isFinite(at) || nowMs - at >= SETTLE_MS;
}

/** An outcome for a record left unmarked, so a later tick asks again. */
function askedAgain(
  about: { record: string; target: string },
  why: string,
): EndRunOutcome {
  return {
    ...about,
    outcome: "left",
    detail: `${why}; a later tick asks again`,
  };
}

/** The runtime's receipt, why it gave none, or `null` where the tick has no time left to ask. */
async function ask(
  record: ReadRecord["record"],
  endRun: EndRun,
): Promise<RuntimeReceipt | string | null> {
  try {
    const asked = endRun({
      id: record.id,
      workspace: record.workspace,
      ...(record.runtime === undefined ? {} : { runtime: record.runtime }),
    });
    return asked === null ? null : await asked;
  } catch (error) {
    return failureText(error);
  }
}

/** Mark the run as asked, with the event of a process that outlived it; why that could not be recorded, or `null`. */
function recordAsked(
  record: ReadRecord["record"],
  receipt: RuntimeReceipt,
  nowMs: number,
  target: string,
  root?: string,
): string | null {
  try {
    const runEndedAt = isoFromMs(nowMs);
    const db = stateDb(root);
    inTransaction(db, () => {
      if (receipt.outlived === true)
        insertRow(db, {
          kind: "event",
          key: `outlived ${record.id}`,
          at: runEndedAt,
          repo: record.repo,
          stage: record.action,
          target,
          event: "outlived",
          account: record.account,
          class: null,
          reason: receipt.detail,
        });
      writeRecord({ ...record, runEndedAt }, root);
    });
    record.runEndedAt = runEndedAt;
    return null;
  } catch (error) {
    return `${receipt.detail}; that it was asked could not be recorded: ${failureText(error)}`;
  }
}

/** What to report of one answer, the record marked unless it is to be asked again. */
function settled(
  record: ReadRecord["record"],
  receipt: RuntimeReceipt | string,
  nowMs: number,
  about: { record: string; target: string },
  root?: string,
): EndRunOutcome | null {
  // No answer, or nothing removed yet: the record stays unmarked.
  if (typeof receipt === "string") return askedAgain(about, receipt);
  if (receipt.retry === true) return askedAgain(about, receipt.detail);
  const unrecorded = recordAsked(record, receipt, nowMs, about.target, root);
  if (unrecorded !== null) return askedAgain(about, unrecorded);
  if (receipt.nothingLeft === true) return null;
  return {
    ...about,
    outcome: receipt.ok ? "ended" : "left",
    detail: receipt.detail,
  };
}

/** Ask the runtime to end what each ended run of `records` left, once; what it ended or left, a run that left nothing unreported. */
export async function endRuns(
  records: ReadRecord[],
  endRun: EndRun,
  nowMs: number,
  root?: string,
): Promise<EndRunOutcome[]> {
  const outcomes: EndRunOutcome[] = [];
  for (const r of records) {
    if (!due(r, nowMs)) continue;
    const { record } = r;
    const about = { record: record.id, target: targetOf(record) };
    const receipt = await ask(record, endRun);
    if (receipt === null) break;
    const outcome = settled(record, receipt, nowMs, about, root);
    if (outcome !== null) outcomes.push(outcome);
  }
  return outcomes;
}
