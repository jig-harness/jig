/**
 * Each launched stage's expectation of how it progresses while it runs,
 * and the stages running outside theirs (**drifting**):
 *
 * - a drive's unresolved review threads fall: each tick records, for the
 *   drive's launch record, the unresolved-thread count at the ledger's
 *   current round the first time it sees that round (`sampleThreads`, the
 *   state database's `thread_samples` table, keyed by the record and the
 *   round); the drive drifts when the count at the latest recorded round is
 *   not below the count `dispatch.drive_rounds_flat` recorded rounds
 *   earlier. Rounds the tick never saw are gaps, not samples;
 * - a pickup opens a pull request within `dispatch.pickup_within` of its
 *   launch;
 * - a follow-up ends within `dispatch.followup_within` of its launch.
 *
 * A drifting stage is reported with the evidence and notified once, keyed
 * by the launch record and the expectation it broke; a session already
 * notified as waiting past `blocked_after` is not notified for drift while
 * that notification stands. Drift is never acted on: the stage keeps
 * running and keeps its slot. Stages the dispatcher did not launch carry no
 * expectation.
 */
import { swallow } from "../../shared/errors.ts";
import { ok, type Outcome } from "../../shared/outcome.ts";
import { unresolvedThreadCount } from "./forge.ts";
import {
  isDrive,
  type LaunchRecord,
  type ReadRecord,
  type ThreadSample,
  targetOf,
  writeRecord,
} from "./launches.ts";
import { stateDb } from "./state.ts";
import { pickupNotice } from "./notices.ts";
import type { SessionsReport } from "./runtime/port.ts";
import type {
  Action,
  DispatchSection,
  DrivenPr,
  Evidence,
  Running,
} from "./types.ts";
import { currentIso, parseMs } from "../../shared/time.ts";
import { testLockNote } from "./test-lock-waits.ts";
import { minutes } from "../../shared/machine-file/duration.ts";

/** A drive record still running: its wrapper alive. */
function runningDrive(r: ReadRecord): boolean {
  return isDrive(r.record) && r.state.kind === "alive";
}

/**
 * A reader of unresolved thread counts that asks the forge once per pull
 * request, for every consumer of one tick; a count `held`, the hub's copy,
 * answers its pull request with no forge request.
 */
export function tickThreadReader(
  slug: string,
  held?: ReadonlyMap<number, number>,
  count: typeof unresolvedThreadCount = unresolvedThreadCount,
): (pr: number) => Promise<Outcome<number>> {
  const reads = new Map<number, Promise<Outcome<number>>>();
  return (pr) => {
    let read = reads.get(pr);
    if (read === undefined) {
      const kept = held?.get(pr);
      read = kept === undefined ? count(slug, pr) : Promise.resolve(ok(kept));
      reads.set(pr, read);
    }
    return read;
  };
}

/**
 * Record, on each running drive's launch record of `repo`, the unresolved
 * thread count at its ledger's current round, the first tick that sees the
 * round. A count that cannot be read leaves a gap.
 */
export async function sampleThreads(
  records: ReadRecord[],
  repo: string,
  drives: DrivenPr[],
  count: (pr: number) => Promise<Outcome<number>>,
  root?: string,
): Promise<void> {
  for (const r of records) {
    const { record } = r;
    if (record.repo !== repo || !runningDrive(r)) continue;
    const round = drives.find((d) => d.number === record.pr)?.evidence.round;
    if (typeof round !== "number") continue;
    const samples = record.samples ?? [];
    if (samples.some((s) => s.round === round)) continue;
    let read: Outcome<number>;
    try {
      read = await count(record.pr as number);
    } catch (error) {
      swallow(error, `PR #${record.pr}'s threads at round ${round} are a gap`);
      continue;
    }
    if (!read.ok) {
      swallow(
        read.failure,
        `PR #${record.pr}'s threads at round ${round} are a gap`,
      );
      continue;
    }
    const threads = read.value;
    const sample = { round, threads, at: currentIso() };
    stateDb(root)
      .query(
        `INSERT INTO thread_samples (launch, round, threads, at) VALUES (?, ?, ?, ?)
         ON CONFLICT (launch, round) DO NOTHING`,
      )
      .run(record.id, round, threads, sample.at);
    record.samples = [...samples, sample];
  }
}

/**
 * Record, on each running pickup's launch record of `repo`, the first tick
 * that sees a pull request in its workspace created after the launch: one
 * the workspace already carried is not this pickup's, and the pull request
 * may close or merge before the pickup ends, so its expectation stays met.
 * A pull request whose creation time is not known is not counted.
 */
export function observeOpened(
  records: ReadRecord[],
  repo: string,
  sessions: SessionsReport,
  created: ReadonlyMap<number, string>,
  root?: string,
): void {
  for (const r of records) {
    const { record } = r;
    if (
      record.repo !== repo ||
      record.action !== "pickup" ||
      r.state.kind !== "alive" ||
      record.openedAt !== undefined
    )
      continue;
    if (!openedByPickup(r, sessions, created)) continue;
    record.openedAt = currentIso();
    writeRecord(record, root);
  }
}

/** Whether the record's workspace carries a pull request created at or after the launch. */
function openedByPickup(
  r: ReadRecord,
  sessions: SessionsReport,
  created: ReadonlyMap<number, string>,
): boolean {
  const launched = parseMs(r.record.createdAt);
  return (workspaceOf(r, sessions)?.prs ?? []).some((n) => {
    const at = parseMs(created.get(n) ?? "");
    return Number.isFinite(at) && at >= launched;
  });
}

export interface DriftInput {
  slug: string;
  section: DispatchSection;
  launches: ReadRecord[];
  sessions: SessionsReport;
  /** Each pull request's creation time, for telling this pickup's pull request from an older one. */
  created: ReadonlyMap<number, string>;
  /** Each item's state as the tracker read it, for a pickup's evidence. */
  itemStates: ReadonlyMap<string, string>;
  /** The launch records a waiting notification is planned for this tick. */
  waiting: ReadonlySet<string>;
  nowMs: number;
}

/** A broken expectation: which, and the evidence. */
interface Broken {
  expectation: string;
  why: string;
  evidence: Evidence;
}

function counts(samples: ThreadSample[]): string {
  return samples.map((s) => `round ${s.round}: ${s.threads}`).join(", ");
}

/** Whether a drive's unresolved threads failed to fall over the window. */
function driveDrift(r: ReadRecord, flat: number): Broken | null {
  const samples = [...(r.record.samples ?? [])].sort(
    (a, b) => a.round - b.round,
  );
  if (samples.length <= flat) return null;
  const latest = samples.at(-1) as ThreadSample;
  const earlier = samples[samples.length - 1 - flat] as ThreadSample;
  if (latest.threads < earlier.threads) return null;
  return {
    expectation: "unresolved threads fall",
    why: `its unresolved threads went from ${earlier.threads} at round ${earlier.round} to ${latest.threads} at round ${latest.round}, not below over ${flat} recorded round(s) (dispatch.drive_rounds_flat)`,
    evidence: { threadsPerRound: counts(samples) },
  };
}

/** The workspace a record runs in, as the runtime reports it; `undefined` when it reports none. */
function workspaceOf(r: ReadRecord, sessions: SessionsReport) {
  if (!sessions.ok || r.record.workspace === null) return undefined;
  const path = r.record.workspace.path;
  return sessions.workspaces.find((w) => w.path === path);
}

/** The reason with the record's test-lock wait: a current wait explains the overrun, a past one is added to it. */
function withWait(why: string, record: LaunchRecord, nowMs: number): string {
  const wait = testLockNote(record, nowMs);
  if (wait === null) return why;
  return record.testLockWait?.waiting ? wait : `${why}; ${wait}`;
}

/** Whether a pickup or a follow-up has run past its window without what it owes. */
function sessionDrift(r: ReadRecord, input: DriftInput): Broken | null {
  const { record } = r;
  const elapsed = input.nowMs - parseMs(record.createdAt);
  const since = { sinceLaunch: minutes(elapsed) };
  if (record.action === "followup") {
    const within = input.section.followupWithinMs;
    if (elapsed <= within) return null;
    return {
      expectation: "ends within followup_within",
      why: withWait(
        `it has run ${minutes(elapsed)} without ending (dispatch.followup_within ${minutes(within)})`,
        record,
        input.nowMs,
      ),
      evidence: since,
    };
  }
  const within = input.section.pickupWithinMs;
  if (elapsed <= within || record.openedAt !== undefined) return null;
  const workspace = workspaceOf(r, input.sessions);
  // An unread runtime cannot say whether the pull request exists.
  if (
    workspace === undefined ||
    openedByPickup(r, input.sessions, input.created)
  )
    return null;
  return {
    expectation: "opens a pull request within pickup_within",
    why: withWait(
      `it has run ${minutes(elapsed)} and opened no pull request (dispatch.pickup_within ${minutes(within)})`,
      record,
      input.nowMs,
    ),
    evidence: {
      ...since,
      itemState: input.itemStates.get(record.item ?? "") ?? null,
      workspace: workspace.path,
    },
  };
}

/** The expectation a running record breaks, if any. */
function broken(r: ReadRecord, input: DriftInput): Broken | null {
  if (r.state.kind !== "alive") return null;
  if (isDrive(r.record)) {
    const drift = driveDrift(r, input.section.driveRoundsFlat);
    return drift === null
      ? null
      : { ...drift, why: withWait(drift.why, r.record, input.nowMs) };
  }
  return sessionDrift(r, input);
}

/**
 * The drifting stages among this machine's running launch records: a
 * notification each, or a line in the report while a waiting notification
 * for the same record stands.
 */
export function planDrift(input: DriftInput): {
  actions: Action[];
  running: Running[];
} {
  const actions: Action[] = [];
  const running: Running[] = [];
  for (const r of input.launches) {
    const found = broken(r, input);
    if (found === null) continue;
    const { record } = r;
    const target = targetOf(record);
    const reason = `drifting: the ${record.action} launched ${record.createdAt} breaks its expectation (${found.expectation}): ${found.why}; never acted on, it keeps running and keeps its slot`;
    const stage = isDrive(record)
      ? "rearm"
      : record.action === "pickup"
        ? "pickup"
        : "followup";
    const evidence = {
      record: record.id,
      stage,
      account: record.account,
      ...found.evidence,
    };
    if (input.waiting.has(record.id)) {
      running.push({
        target,
        stage,
        reason: `${reason}; not notified while its waiting notification stands`,
        evidence,
        drifting: true,
      });
      continue;
    }
    actions.push({
      stage: "notify",
      target,
      record: "runtime",
      reason,
      evidence,
      cause: "drifting",
      notice: pickupNotice(
        input.slug,
        `${target} drifting, record ${record.id}, expectation ${found.expectation}`,
        `${target}: the ${record.action} session ${reason}`,
      ),
      ...(record.workspace === null
        ? {}
        : { workspace: record.workspace.path }),
    });
  }
  return { actions, running };
}
