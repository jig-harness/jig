/**
 * The follow-ups in the plan: every pull request merged since the
 * follow-up stage's start, classified by its follow-up markers (the
 * follow-up's shared records, read through `followup-marker.ts`), this
 * machine's launch records and the follow-ups' outcome records
 * (`followup-outcomes.ts`):
 *
 * | Markers | The tick |
 * | --- | --- |
 * | none trusted | wants a follow-up (an untrusted one is ignored, and named); held while this host's last pass of it waits for a rate limit's reset or on an arm still pending |
 * | more than one trusted | reports them, naming the earliest, which holds the follow-up for the marker commands; a person settles which run stands |
 * | a trusted one that does not read | reports it, starts nothing |
 * | a manual run's, marked done | quiet: done |
 * | a manual run's, not marked done | quiet: held by that run, reported with its author and age, until it goes stale |
 * | another host's, its answer done | quiet: done |
 * | another host's, its answer failed | a failed follow-up: notified, never started again |
 * | another host's, no answer yet | running, held by that host, until it goes stale |
 * | a manual run's or another host's with no answer, stale, never released | released: the marker deleted, so a later tick starts the follow-up again |
 * | the same, stale, a claim on it released before | notified to a person, never released twice |
 * | this host's, its outcome done | quiet: done |
 * | this host's, its launch record still holding | running |
 * | this host's, its pass died with no result and no question, or could not record its result or exit on this host (whatever it said), not itself a run again, launched while `failures.rerun_died` was not `0`, while the host's health check fails | running: held as it stands, whatever its age, with no notice and no release; the host's own need is the one a person sees |
 * | the same, while the host's health check passes: a death within the session lease, or an unwritten result at any age | running: the tick releases the marker, and a later tick runs the follow-up again once, within the pull request's recovery budget |
 * | this host's, its outcome failed on a question tagged with a routine class, or failed before passes tagged their questions, not itself a run again | running: the tick releases the marker, and a later tick runs the follow-up again once with the class's standing answer (every class's, for one that failed before), within the same recovery budget (`routine-reruns.ts`) |
 * | this host's, its pass recorded `waits` for a rate limit, or stopped on an untagged question that names a rate limit, fewer than 3 such waits in a row since a person last started it; or recorded `waits --reason pending` before `dispatch.followup_within` passed since its window's first pending wait | running: held until the time it named (an hour after a question), whatever answer other than done its marker carries; then the tick releases the marker, and a later tick starts the follow-up again as a first run (`followup-waits.ts`) |
 * | this host's, its pass recorded `waits --reason pending` past its window on an arm no earlier run went past its window on, and the release tags that arm names all exist and the workflow runs it links to have all finished when the tick reads them again within 15 minutes of the pass's end (`arm-reread.ts`) | running: the tick releases the marker, and a later tick runs the follow-up again as a new run |
 * | this host's, its pass waited on a rate limit so 3 times in a row, or found its arm still pending once `dispatch.followup_within` had passed since the run's first pending wait | a failed follow-up: notified, the rate limit or the pending arm named, with the question it stopped on, never started again until a person deletes its marker or chooses to run it again, which starts a new run |
 * | this host's, its outcome failed on an untagged question or none, its run again failed, died or could not record its result, a death older than the session lease, one launched under `failures.rerun_died: 0`, or record and outcome both gone | a failed follow-up: notified on the configured cadence, with the question its pass stopped on when it stated one (never one from a pass whose result could not be written: that question is the host's fault), never started again |
 * | this host's, naming a record for anything else | reports it, starts nothing |
 *
 * A tick's marker names the host that posted it; one that names none was
 * posted before markers named their host, and is read as this host's; the
 * host whose launch record it names writes its own host onto it when it ends
 * it. This
 * host's own marker is read through its launch record and outcome record,
 * and through the answer written on the marker once both are gone.
 *
 * A death or an unwritten result is the host's fault, so its run again
 * waits for the host's health check (`rerun-gate.ts`), released and
 * launched only by a tick whose previous tick passed it. While the check
 * fails, every death of this host's follow-ups that is not itself a run
 * again is held as it stands, whatever its age: no notice, no release. Once
 * it passes, a death's own age limit, the session lease, applies again: a
 * death older than it goes to a person, since the session may have been
 * settled by one and nothing tells it from an abandoned one. A pass the
 * host's database failed is not that case: its result or its exit could not
 * be written, so the host kept evidence of it (`unwritten-result.ts`), and
 * that run again has no age limit.
 *
 * A marker is a claim, not a completion; a person settles a failed or
 * held follow-up by deleting its marker (wanted again) or, for a manual
 * run, by marking it done.
 *
 * A claim nobody can see the end of, a manual run's not marked done or
 * another host's with no answer, is **stale** once it is older than
 * `dispatch.followup_stale_after` and no session the runtime reports is
 * joined to its pull request: the run that made it stopped short (on a
 * question, a crash, a closed session) and will not finish. A claim whose
 * age does not read, or a runtime that cannot say, holds it as before. The
 * host that owns the repository releases a stale claim once per pull
 * request (`followup-releases.ts`); a claim that goes stale again after
 * that is notified, with its age and whose claim it is, and never released
 * a second time, since a follow-up that stalls twice wants a person.
 */
import {
  reportEvidence,
  reportFramed,
  reportQuestion,
} from "./report-needs.ts";
import type { FollowupOutcome } from "./followup-outcomes.ts";
import { outcomeOf } from "./followup-outcomes.ts";
import type { FollowupRelease } from "./followup-releases.ts";
import { trustedMarkers } from "./followup-marker.ts";
import { holding } from "./holding.ts";
import { testLockNote } from "./test-lock-waits.ts";
import { holds, type ReadRecord, targetOf } from "./launches.ts";
import { followupFailedNotice, staleClaimNotice } from "./notices.ts";
import { followupUnreportedNeed } from "./followup-unreported.ts";
import { type TerminalWaivers, waivedFor } from "./followup-waivers.ts";
import type { SessionsReport, Workspace } from "./runtime/port.ts";
import { localRecoverySpent } from "./no-cause-stops.ts";
import { RECOVERY_FACTS } from "./recovery-facts.ts";
import {
  diedWithoutResult,
  isRerun,
  retriedDeath,
  retryableStartup,
  unwrittenResult,
} from "./session-startup.ts";
import { questionOf } from "./session.ts";
import { type RoutineRerun, routineRerun } from "./routine-reruns.ts";
import {
  owedWait,
  spentWords,
  waitOver,
  waitStreak,
  type WaitStreak,
  waitsSpent,
  waitWords,
} from "./followup-waits.ts";
import type { Action, FollowupMarker, MarkedPr, RepoReport } from "./types.ts";
import { armWords } from "../../shared/pickup-wait-for.ts";
import { parseMs } from "../../shared/time.ts";
import type { TickOutcome } from "../../shared/records/followup-values.ts";
import { Defect } from "../../shared/errors.ts";

export interface FollowupInput {
  slug: string;
  command: string;
  merged: MarkedPr[];
  launches: ReadRecord[];
  outcomes: ReadonlyMap<number, FollowupOutcome>;
  /** This host, as its markers name it; `null` when the shared records name none. */
  host: string | null;
  /** The runtime's answer: a claim a running session is joined to is not stale. */
  sessions: SessionsReport;
  /** `dispatch.followup_stale_after`. */
  staleAfterMs: number;
  /** The claims this host released, by pull request. */
  releases: ReadonlyMap<number, FollowupRelease>;
  /** Whether this host owns the repository: only the owner releases a claim. */
  owner: boolean;
  /** The launch records whose marker a tick released as a retry, and whose claims owe nothing more (`settledEnds`). */
  retried: ReadonlySet<string>;
  /** Why runs again of the follow-ups the host failed are held (`rerun-gate.ts`); `null` while the host's health check passes. */
  rerunsHeld: string | null;
  /** The launch records of follow-ups whose spent pending arm the tick read again as settled (`arm-reread.ts`). */
  armsSettled?: ReadonlySet<string>;
  /** The unreportable terminals a person waived, by pull request and workspace. */
  terminalWaivers?: TerminalWaivers | undefined;
  nowMs: number;
}

type Plan = Pick<RepoReport, "actions" | "running" | "unplaced" | "quiet">;
type Want = (
  action: Action,
  joined: (w: Workspace) => boolean,
  recover?: (workspace: string, reason: string) => Action,
  settled?: (w: Workspace) => boolean,
) => void;

function age(createdAt: string, nowMs: number): string {
  const at = parseMs(createdAt);
  if (!Number.isFinite(at)) return "an unknown time";
  const minutes = Math.floor((nowMs - at) / 60_000);
  return minutes < 120 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`;
}

function hoursOf(ms: number): string {
  return ms % 3_600_000 === 0
    ? `${ms / 3_600_000}h`
    : `${Math.round(ms / 60_000)}m`;
}

/**
 * A claim with no end a tick can see: held by `held` while it is inside
 * `followup_stale_after`, a running session is joined to its pull request,
 * or either cannot be read; once stale, released, or notified when a claim
 * on the pull request was released before.
 */
function planClaimed(
  input: FollowupInput,
  pr: MarkedPr,
  marker: FollowupMarker,
  claimant: string,
  plan: Plan,
  held: () => void,
): void {
  const posted = parseMs(marker.createdAt);
  const joined = holding(input.sessions, (w) => w.prs.includes(pr.number));
  if (
    !Number.isFinite(posted) ||
    input.nowMs - posted < input.staleAfterMs ||
    joined.kind !== "free"
  ) {
    held();
    return;
  }
  const target = `PR #${pr.number}`;
  const ageText = age(marker.createdAt, input.nowMs);
  const facts = `${claimant} claimed it ${ageText} ago (marker comment ${marker.id}), has not marked it done, and no session is joined to it, past dispatch.followup_stale_after ${hoursOf(input.staleAfterMs)}`;
  const evidence = {
    url: pr.url,
    marker: marker.id,
    by: marker.login,
    claimant,
    claimedAt: marker.createdAt,
  };
  const earlier = input.releases.get(pr.number);
  if (earlier !== undefined && earlier.marker !== marker.id) {
    plan.actions.push({
      stage: "notify",
      target,
      record: "forge",
      reason: `stale follow-up claim, again: ${facts}; the tick released ${earlier.claimant}'s stale claim (marker comment ${earlier.marker}) once and does not release a second, a person settles it`,
      evidence: { ...evidence, released: earlier.marker },
      cause: "followup-stale",
      notice: staleClaimNotice(input.slug, pr, {
        marker: marker.id,
        claimant,
        age: ageText,
        manual: marker.run.kind === "manual",
        earlier,
      }),
    });
    return;
  }
  if (!input.owner) {
    plan.quiet.push({
      target,
      class: "followup-held",
      why: `${facts}; the host that owns the repository releases it`,
    });
    return;
  }
  plan.actions.push({
    stage: "followup",
    target,
    record: "forge",
    reason: `stale follow-up claim: ${facts}; the tick deletes the marker once, and a later tick starts the follow-up again`,
    evidence,
    release: {
      marker: marker.id,
      login: marker.login,
      claimant,
      claimedAt: marker.createdAt,
    },
  });
}

function failed(
  input: FollowupInput,
  pr: MarkedPr,
  marker: FollowupMarker,
  why: string,
  launched: boolean,
  question: string | null = null,
): Action {
  return {
    stage: "notify",
    target: `PR #${pr.number}`,
    record: "forge",
    reason: `failed follow-up: ${why}; never started again by the tick, a person settles it`,
    evidence: {
      url: pr.url,
      marker: marker.id,
      by: marker.login,
      ...(question === null ? {} : { question }),
    },
    cause: "followup-failed",
    notice: followupFailedNotice(input.slug, pr, marker.id, why, question),
    // The ended row of a follow-up this machine ran holds the failure; one it has no record of has no row.
    ...(launched ? { launched: true as const } : {}),
  };
}

/** How the follow-up a tick's marker names ended: its outcome record's, else its launch record's; `null` while it has not. */
function endedAs(
  input: FollowupInput,
  pr: number,
  id: string,
  found: ReadRecord | undefined,
): TickOutcome | null {
  const outcome = input.outcomes.get(pr);
  if (outcome?.record === id) return outcome.outcome;
  return found === undefined ? null : outcomeOf(found);
}

/** Why the launch record a marker names is not this pull request's follow-up; `null` when it is, or is not on this machine. */
function foreignRecord(
  found: ReadRecord | undefined,
  pr: MarkedPr,
  marker: number,
  id: string,
): string | null {
  if (
    found === undefined ||
    (found.record.action === "followup" && found.record.pr === pr.number)
  )
    return null;
  return `its follow-up marker (comment ${marker}) names launch record ${id}, which is a ${found.record.action} of ${targetOf(found.record)}: a person settles it`;
}

/** A pull request another host's marker claims, by the answer that host wrote on it. */
function planForeignMarker(
  input: FollowupInput,
  pr: MarkedPr,
  marker: FollowupMarker & { run: { kind: "tick"; host: string } },
  plan: Plan,
): void {
  const target = `PR #${pr.number}`;
  const { record, host, outcome } = marker.run;
  const named = `host ${host}'s launch record ${record} (marker comment ${marker.id})`;
  switch (outcome) {
    case "done":
      plan.quiet.push({
        target,
        class: "followup-done",
        why: `the follow-up under ${named} recorded done`,
      });
      return;
    case "failed":
      plan.actions.push(
        failed(
          input,
          pr,
          marker,
          `its pass under ${named} ended without recording done; that host's report carries the question it stopped on, if any`,
          false,
        ),
      );
      return;
    case undefined:
      break;
    default:
      assertNever(outcome);
      return;
  }
  planClaimed(
    input,
    pr,
    marker,
    `host ${host}'s launch record ${record}`,
    plan,
    () =>
      plan.running.push({
        target,
        stage: "followup",
        reason: `held by host ${host}: ${named} claims its follow-up, and that host has not written its answer`,
        evidence: { record, marker: marker.id, host },
      }),
  );
}

/** Fails to compile when a switch over a closed set misses a member, so a new outcome is planned on purpose. */
function assertNever(value: never): never {
  throw new Defect(`unplanned follow-up outcome ${JSON.stringify(value)}`);
}

/** The record's test-lock wait as a reason suffix, empty when it recorded none. */
function waitNote(found: ReadRecord): string {
  const note = testLockNote(found.record);
  return note === null ? "" : `; ${note}`;
}

/** A pull request the tick's own marker claims, by the record it names and the outcome. */
function planTickMarker(
  input: FollowupInput,
  pr: MarkedPr,
  marker: FollowupMarker & { run: { kind: "tick" } },
  plan: Plan,
): void {
  const target = `PR #${pr.number}`;
  const id = marker.run.record;
  const found = input.launches.find((r) => r.record.id === id);
  const ended = endedHere(input, pr.number, marker, found);
  const unsettled = foreignRecord(found, pr, marker.id, id);
  if (unsettled !== null) {
    plan.unplaced.push({ target, record: "forge", reason: unsettled });
    return;
  }
  switch (ended) {
    case "done":
      plan.quiet.push({
        target,
        class: "followup-done",
        why: `the follow-up under launch record ${id} recorded done`,
      });
      return;
    case "failed":
    case null:
      break;
    default:
      assertNever(ended);
      return;
  }
  if (waitedOn(input, marker, found, ended, plan, target)) return;
  const released = releaseWhy(input, pr.number, marker, found, ended);
  if (released !== null) {
    const held = released.fault ? input.rerunsHeld : null;
    plan.running.push({
      target,
      stage: "followup",
      reason:
        held === null
          ? `launch record ${id}'s pass ${released.what}: the tick releases its marker (comment ${marker.id}), and a later tick runs the follow-up again once`
          : `launch record ${id}'s pass ${released.what}: held while ${held}; once it passes, ${
              found !== undefined && retriedDeath(found, input.nowMs)
                ? `the tick releases its marker (comment ${marker.id}), and a later tick runs the follow-up again once`
                : "a death older than the session lease goes to a person"
            }`,
      evidence: { record: id, marker: marker.id },
    });
    return;
  }
  if (
    found !== undefined &&
    (holds(found.state) || retryableStartup(found)) &&
    ended === null
  ) {
    plan.running.push({
      target,
      stage: "followup",
      reason: `launch record ${id} (${found.state.kind}) holds its follow-up, claimed by marker comment ${marker.id}${waitNote(found)}`,
      evidence: { record: id, marker: marker.id },
    });
    return;
  }
  plan.actions.push(failedTick(input, pr, marker, found, ended === "failed"));
}

/**
 * What the pass of a follow-up the tick releases the marker of did, in
 * words, and whether that is the host's fault: it died for the first time or
 * could not record its result, or it ended failed on a question that owes a
 * routine run again; `null` when its marker is not released.
 */
function releaseWhy(
  input: FollowupInput,
  pr: number,
  marker: FollowupMarker & { run: { kind: "tick" } },
  found: ReadRecord | undefined,
  ended: TickOutcome | null,
): { what: string; fault: boolean } | null {
  if (
    found !== undefined &&
    (retriedDeath(found, input.nowMs) || heldDeath(input, found))
  )
    return { what: faultOf(found), fault: true };
  if (ended !== "failed") return null;
  const owed = routineRerun(input.outcomes.get(pr), input.launches);
  return owed?.record === marker.run.record
    ? {
        what: `${stoppedOn(owed)}, so it runs again with the standing answer`,
        fault: false,
      }
    : null;
}

/**
 * A death, of any age, that the failing health check holds: one that would
 * be run again were it recent, so it waits for the check rather than going
 * to a person while the host's own need stands.
 */
function heldDeath(input: FollowupInput, r: ReadRecord): boolean {
  return (
    input.rerunsHeld !== null &&
    r.record.rerunDied !== 0 &&
    diedWithoutResult(r) &&
    !isRerun(r.record)
  );
}

/** What the host's fault did to a follow-up's pass, in words: its result or exit was not written, or it died. */
function faultOf(r: ReadRecord): string {
  return unwrittenResult(r)
    ? "could not record its result on this host"
    : "died with no result and no question";
}

/** What a follow-up that owes a routine run again stopped on, in words. */
function stoppedOn(owed: RoutineRerun): string {
  return owed.legacy
    ? "failed before passes tagged their questions"
    : `stopped on a routine question (${owed.standing.classes.join(", ")})`;
}

/**
 * A follow-up whose pass waits for a rate limit's reset or on an arm still
 * pending, as running until the tick releases its marker; whether it was
 * one.
 */
function plannedWait(
  input: FollowupInput,
  marker: FollowupMarker & { run: { kind: "tick" } },
  found: ReadRecord | undefined,
  ended: TickOutcome | null,
  plan: Plan,
  target: string,
): boolean {
  const wait = ended === "failed" ? owedWait(found, input.launches) : null;
  if (wait === null) return false;
  const id = marker.run.record;
  const after = waitOver(wait, input.nowMs)
    ? "; that time has passed, so the tick releases its marker"
    : ": the tick releases its marker after that";
  plan.running.push({
    target,
    stage: "followup",
    reason: `launch record ${id}'s pass ${waitWords(wait)}${after} (comment ${marker.id}), and a later tick runs the follow-up again`,
    evidence: { record: id, marker: marker.id, until: wait.until },
  });
  return true;
}

/** A follow-up held for a wait it recorded, or for an arm it spent and the tick read as settled. */
function waitedOn(
  input: FollowupInput,
  marker: FollowupMarker & { run: { kind: "tick" } },
  found: ReadRecord | undefined,
  ended: TickOutcome | null,
  plan: Plan,
  target: string,
): boolean {
  return (
    plannedWait(input, marker, found, ended, plan, target) ||
    settledArm(input, marker, found, ended, plan, target)
  );
}

/**
 * A follow-up whose wait went past `dispatch.followup_within` on an arm the
 * tick read again as settled, its named release tags all existing now: as
 * running until the tick releases its marker, so it runs once more; whether
 * it was one.
 */
function settledArm(
  input: FollowupInput,
  marker: FollowupMarker & { run: { kind: "tick" } },
  found: ReadRecord | undefined,
  ended: TickOutcome | null,
  plan: Plan,
  target: string,
): boolean {
  const spent = ended === "failed" ? waitsSpent(found, input.launches) : null;
  if (spent === null || input.armsSettled?.has(spent.record) !== true)
    return false;
  const id = marker.run.record;
  plan.running.push({
    target,
    stage: "followup",
    reason: `launch record ${id}'s pass found ${armWords(spent.wait)} still pending past dispatch.followup_within, and read again this tick, ${settledWords(spent)}: the tick releases its marker (comment ${marker.id}), and a later tick runs the follow-up again once`,
    evidence: { record: id, marker: marker.id },
  });
  return true;
}

/** What the tick's re-read of a spent arm found settled, in words: its tags exist, its runs finished. */
function settledWords(spent: WaitStreak): string {
  const tags =
    spent.reread.length === 0 ? [] : [`${spent.reread.join(", ")} now exist`];
  const runs =
    spent.rereadRuns.length === 0
      ? []
      : [
          `the run${spent.rereadRuns.length === 1 ? "" : "s"} ${spent.rereadRuns.map((r) => `${r.slug}#${r.id}`).join(", ")} finished`,
        ];
  return [...tags, ...runs].join(" and ");
}

/** A failed follow-up this host's marker claims: its pass ended short of done, or its record and outcome are both gone. */
function failedTick(
  input: FollowupInput,
  pr: MarkedPr,
  marker: FollowupMarker & { run: { kind: "tick" } },
  found: ReadRecord | undefined,
  ended: boolean,
): Action {
  const id = marker.run.record;
  const outcome = input.outcomes.get(pr.number);
  const kept = outcome?.record === id ? outcome : undefined;
  const stoppedOn = ended ? questionFor(found, kept) : null;
  // A pass whose result the host could not write wrote no report a person reads.
  const report =
    ended && found !== undefined && !unwrittenResult(found)
      ? found.report
      : null;
  const question =
    stoppedOn === null ? null : reportQuestion(report, stoppedOn);
  const asked =
    question === null ? "" : `, on a question for a person: ${question}`;
  const again = againWords(found, kept);
  const why = ended
    ? endedWhy(id, waitsSpent(found, input.launches), `${asked}${again}`)
    : `marker comment ${marker.id} names launch record ${id}, and neither that record nor its outcome is on this machine`;
  const action = failed(input, pr, marker, why, ended, question);
  action.evidence.record = id;
  Object.assign(action.evidence, reportEvidence(report));
  const framed = ended ? reportFramed(found?.framed, report) : undefined;
  if (framed !== undefined) action.framed = framed;
  return action;
}

/** Why a follow-up whose pass ended short of done is a person's: the rate limit it met too often, else what it said, and what it said either way. */
function endedWhy(
  id: string,
  spent: ReturnType<typeof waitsSpent>,
  said: string,
): string {
  return spent !== null
    ? `${spentWords(id, spent)}${said}`
    : `its pass under launch record ${id} ended without recording done${said}`;
}

/**
 * The question a failed follow-up's pass stopped on: its launch record's
 * trailing question, else its closing report's, else, for a pass parked on
 * the decision it framed, that decision's, else its outcome record's; `null` when none keeps one, or when the
 * host could not write the pass's result, whose question is the host's.
 */
function questionFor(
  found: ReadRecord | undefined,
  kept: FollowupOutcome | undefined,
): string | null {
  if (found !== undefined && unwrittenResult(found)) return null;
  return (
    questionOf(found?.state) ??
    found?.report?.report.question ??
    (found?.result === "parked"
      ? found.framed?.decision.call.question
      : undefined) ??
    kept?.question ??
    null
  );
}

/** What else a failed follow-up's notice says: that it was itself a run again, or that its outcome record's question does not read; empty for neither. */
function againWords(
  found: ReadRecord | undefined,
  kept: FollowupOutcome | undefined,
): string {
  const unread = kept?.unreadable === undefined ? "" : `; ${kept.unreadable}`;
  const rerun =
    (found !== undefined && isRerun(found.record)) || kept?.rerun === true;
  if (!rerun) return unread;
  if (found !== undefined && unwrittenResult(found))
    return `, its result again unwritten on this host after the tick ran it again once${unread}`;
  return found !== undefined && diedWithoutResult(found)
    ? `, dying again after the tick ran it again once${unread}`
    : `, failing again after the tick ran it again once${unread}`;
}

/**
 * How the follow-up this host's marker names ended: by its outcome record or
 * its launch record, and by the answer written on the marker once both are
 * gone from this host; `null` while it has not.
 */
function endedHere(
  input: FollowupInput,
  pr: number,
  marker: FollowupMarker & { run: { kind: "tick" } },
  found: ReadRecord | undefined,
): TickOutcome | null {
  // A marker a person's answer marked done settles the follow-up, whatever this host's records of the run say.
  if (marker.run.outcome === "done") return "done";
  const ended = endedAs(input, pr, marker.run.record, found);
  if (ended !== null || found !== undefined) return ended;
  return marker.run.outcome ?? null;
}

/** The host another host's marker names, when it is not this one; `null` for this host's own, or one that names none. */
function foreignHost(
  input: FollowupInput,
  marker: FollowupMarker & { run: { kind: "tick" } },
): string | null {
  const { host } = marker.run;
  return host === undefined || input.host === null || host === input.host
    ? null
    : host;
}

/** A pull request a tick's marker claims: another host's by the answer it wrote, this host's by its records. */
function planTick(
  input: FollowupInput,
  pr: MarkedPr,
  marker: FollowupMarker & { run: { kind: "tick" } },
  plan: Plan,
): void {
  const host = foreignHost(input, marker);
  if (host === null) planTickMarker(input, pr, marker, plan);
  else
    planForeignMarker(
      input,
      pr,
      { ...marker, run: { ...marker.run, host } },
      plan,
    );
}

/**
 * The follow-up of a pull request that a follow-up launched now runs again:
 * this host's latest follow-up of it that started, when that one died for
 * the first time or could not record its result, and a tick released its
 * marker as a retry (`retried`);
 * `undefined` otherwise. A launch that never started is skipped, so the
 * startup retry of a run again is one too. A follow-up a person asked for
 * again by deleting a failed marker is a new one, not a run again.
 */
function deathOf(input: FollowupInput, pr: number): ReadRecord | undefined {
  const latest = input.launches
    .filter(
      (r) =>
        r.record.repo === input.slug &&
        r.record.pr === pr &&
        r.record.action === "followup" &&
        !retryableStartup(r),
    )
    .sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt))
    .at(-1);
  return latest !== undefined &&
    latest.record.rerunDied !== 0 &&
    diedWithoutResult(latest) &&
    !isRerun(latest.record) &&
    input.retried.has(latest.record.id)
    ? latest
    : undefined;
}

/**
 * A merged pull request with no trusted follow-up marker: the tick wants
 * one, run again after a death or an unwritten result within the recovery
 * budget, and then only while the host's health check passes.
 */
function wantFollowup(
  input: FollowupInput,
  pr: MarkedPr,
  ignored: readonly { id: number; login: string }[],
  plan: Plan,
  want: Want,
): void {
  const wait = waitStreak(input.launches, input.slug, pr.number);
  if (wait !== null && !wait.spent && !waitOver(wait, input.nowMs)) {
    plan.running.push({
      target: `PR #${pr.number}`,
      stage: "followup",
      reason: `launch record ${wait.record}'s pass ${waitWords(wait)}: the tick starts the follow-up again after that`,
      evidence: { record: wait.record, until: wait.until },
    });
    return;
  }
  const joined = (w: Workspace) => w.prs.includes(pr.number);
  const again = againOf(input, pr);
  if (again?.routine === null && input.rerunsHeld !== null) {
    plan.quiet.push({
      target: `PR #${pr.number}`,
      class: "followup-held",
      why: `launch record ${again.record}'s follow-up ${again.what}: held while ${input.rerunsHeld}; it runs again once that passes`,
    });
    return;
  }
  const spent =
    again === null
      ? null
      : localRecoverySpent(input.slug, pr.number, input.launches, input.nowMs);
  if (again !== null && spent !== null) {
    want(failedRerun(input, pr, again, spent), joined);
    return;
  }
  const reason = wantReason(input, pr, again);
  const action: Action = {
    stage: "followup",
    target: `PR #${pr.number}`,
    record: "forge",
    reason,
    ...againFields(again),
    evidence: {
      url: pr.url,
      head: pr.head,
      mergedAt: pr.mergedAt,
      ...(ignored.length === 0
        ? {}
        : {
            ignoredMarkers: ignored
              .map((m) => `${m.id} by ${m.login}`)
              .join(", "),
          }),
    },
  };
  want(
    action,
    joined,
    followupUnreportedNeed(
      input.slug,
      pr,
      input.command,
      reason,
      false,
      action,
    ),
    waivedFor(input.terminalWaivers, pr.number),
  );
}

/** Why the tick wants the follow-up of a merged pull request with no marker: a first run, or a run again. */
function wantReason(
  input: FollowupInput,
  pr: MarkedPr,
  again: Again | null,
): string {
  const run = `run ${input.command} ${pr.number}`;
  if (again === null)
    return `merged ${pr.mergedAt} with no follow-up marker; ${run}`;
  const answer =
    again.routine === null
      ? ""
      : `, with ${again.routine.legacy ? "every routine class's standing answer" : "its standing answer"}`;
  return `merged ${pr.mergedAt}, and launch record ${again.record}'s follow-up ${again.what}: ${run} again, once${answer}`;
}

/** What a run again's action carries: its recovery-tagged facts and, after a routine question, the standing answer. */
function againFields(again: Again | null): Pick<Action, "facts" | "standing"> {
  if (again === null) return {};
  return {
    facts: again.facts,
    ...(again.routine === null ? {} : { standing: again.routine.standing }),
  };
}

/** A run again a merged pull request with no marker owes: after a death, or after a routine question. */
interface Again {
  record: string;
  /** The marker the failed attempt posted; `null` when no record of it says. */
  marker: number | null;
  /** What the attempt did, in words. */
  what: string;
  facts: string;
  routine: RoutineRerun | null;
}

/** The run again the follow-up of `pr` owes; `null` when it owes none. */
function againOf(input: FollowupInput, pr: MarkedPr): Again | null {
  const died = deathOf(input, pr.number);
  if (died !== undefined)
    return {
      record: died.record.id,
      marker: died.record.marker,
      what: unwrittenResult(died)
        ? "could not record its result on this host"
        : "died with no result",
      facts: `${RECOVERY_FACTS}merged ${pr.mergedAt}`,
      routine: null,
    };
  const routine = routineRerun(input.outcomes.get(pr.number), input.launches);
  if (routine === null) return null;
  const found = input.launches.find((r) => r.record.id === routine.record);
  return {
    record: routine.record,
    marker: found?.record.marker ?? null,
    what: stoppedOn(routine),
    facts: `${RECOVERY_FACTS}routine ${routine.standing.classes.join(", ")}, merged ${pr.mergedAt}`,
    routine,
  };
}

/** One merged pull request: wanted, running, quiet, failed or unplaced. */
function planMerged(
  input: FollowupInput,
  pr: MarkedPr,
  plan: Plan,
  want: Want,
): void {
  const target = `PR #${pr.number}`;
  if ("unreadable" in pr.markers) {
    plan.unplaced.push({
      target,
      record: "forge",
      reason: `its follow-up markers could not be read: ${pr.markers.unreadable}`,
      readFailed: true,
      ...(pr.markers.failure === undefined
        ? {}
        : { failure: pr.markers.failure }),
    });
    return;
  }
  const trusted = trustedMarkers(pr.markers);
  const ignored = pr.markers.filter((m) => !m.trusted);
  if (trusted.length > 1) {
    plan.unplaced.push({
      target,
      record: "forge",
      reason: `it carries ${trusted.length} trusted follow-up markers (comments ${trusted.map((m) => m.id).join(", ")}): two runs may have claimed it; the earliest, comment ${trusted[0]?.id}, holds it by the claim rule, and a person settles which run stands`,
      ...(trusted.some((m) => m.run.kind === "unreadable")
        ? { readFailed: true }
        : {}),
    });
    return;
  }
  const [marker] = trusted;
  if (marker === undefined) {
    wantFollowup(input, pr, ignored, plan, want);
    return;
  }
  if (marker.run.kind === "unreadable") {
    plan.unplaced.push({
      target,
      record: "forge",
      reason: `its follow-up marker (comment ${marker.id} by ${marker.login}) does not read: ${marker.run.reason}`,
      readFailed: true,
    });
    return;
  }
  if (marker.run.kind === "manual") {
    if (marker.run.done) {
      plan.quiet.push({
        target,
        class: "followup-done",
        why: `a follow-up ${marker.login} ran marked it done (comment ${marker.id})`,
      });
      return;
    }
    planClaimed(
      input,
      pr,
      marker,
      `${marker.login}'s ${input.command} run`,
      plan,
      () =>
        plan.quiet.push({
          target,
          class: "followup-held",
          why: `a follow-up ${marker.login} ran claimed it ${age(marker.createdAt, input.nowMs)} ago (comment ${marker.id}) and has not marked it done; mark it done when that run succeeded, or delete it to start the follow-up again; past dispatch.followup_stale_after ${hoursOf(input.staleAfterMs)} with no session joined to it, the tick releases it once`,
        }),
    );
    return;
  }
  const tickMarker = marker as FollowupMarker & { run: { kind: "tick" } };
  if (releasedAccountStartup(input, pr.number, tickMarker)) {
    // The act phase releases this marker first. The launch re-reads all
    // trusted markers and proceeds only if that release actually succeeded.
    wantFollowup(input, pr, ignored, plan, want);
    return;
  }
  planTick(input, pr, tickMarker, plan);
}

/** A follow-up whose run again the pull request's spent recovery budget withholds: a person's. */
function failedRerun(
  input: FollowupInput,
  pr: MarkedPr,
  again: Again,
  spent: string,
): Action {
  const why = `its pass under launch record ${again.record} ${again.what}, and ${spent}`;
  const question = again.routine?.standing.question ?? null;
  const framed = input.launches.find(
    (r) => r.record.id === again.record,
  )?.framed;
  return {
    stage: "notify",
    target: `PR #${pr.number}`,
    record: "forge",
    reason: `failed follow-up: ${why}`,
    evidence: {
      url: pr.url,
      record: again.record,
      ...(question === null ? {} : { question }),
    },
    cause: "followup-failed",
    notice: followupFailedNotice(
      input.slug,
      pr,
      again.marker ?? 0,
      why,
      question,
    ),
    launched: true,
    ...(framed === undefined ? {} : { framed }),
  };
}

/** Account faults get another turn as soon as the owner settles the marker. */
function releasedAccountStartup(
  input: FollowupInput,
  pr: number,
  marker: FollowupMarker & { run: { kind: "tick" } },
): boolean {
  if (
    !input.owner ||
    marker.run.outcome !== undefined ||
    foreignHost(input, marker) !== null
  )
    return false;
  const record = input.launches.find((r) => r.record.id === marker.run.record);
  return (
    record !== undefined &&
    record.record.repo === input.slug &&
    record.record.action === "followup" &&
    record.record.pr === pr &&
    record.record.marker === marker.id &&
    record.result === null &&
    record.state.kind === "ended" &&
    (record.state.exit.startup === "sign-in" ||
      record.state.exit.startup === "breaker") &&
    record.state.exit.wallUnrecorded !== true
  );
}

export function planFollowups(
  input: FollowupInput,
  plan: Plan,
  want: Want,
): void {
  for (const pr of input.merged) planMerged(input, pr, plan, want);
}
