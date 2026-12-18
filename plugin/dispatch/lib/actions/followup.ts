/**
 * `--apply` for follow-ups: one headless pass per merged pull request the
 * plan wants followed up, running the repository's follow-up command
 * (`dispatch.followup_command`) on it, in its workspace. The pass runs
 * through the wrapper a drive's pass runs through (`run.ts`), bound to the
 * admitted account by its configuration directory, so it needs no runtime
 * that binds an interactive session. For each one:
 *
 * 1. the fresh read: still no trusted marker on the pull request, no
 *    running session joined to it (a need the plan raised for a joined
 *    workspace's unreportable terminals gives way to the follow-up once
 *    closing the idle run tabs Jig left there for the pull request clears
 *    them, `followup-run-tabs.ts`, as a replay's read does);
 * 2. admit an account with a free slot and no wall, as a drive's pass is
 *    admitted (under the pass deadline it runs under), and check that the
 *    wrapper's environment resolves to that account's identity;
 * 3. the pull request's workspace: the one joined to it, else a branch
 *    of its own from the merge result, in a workspace named for
 *    the follow-up and the pull request (`dispatched`
 *    in `runtime/port.ts`), under the launch record's id minted here, from
 *    the follow-ups' own lane (`followup-lane.ts`), whose cap and per-tick
 *    budget are checked before the account is admitted;
 * 4. write the launch record, which holds the slot from here on;
 * 5. post the marker naming the record and this host, the follow-up's
 *    shared record (`shared/records/shared.ts`), which reads it back: an
 *    earlier trusted marker wins, and this one is deleted and the record
 *    removed without starting anything; a read-back that fails, or that
 *    never lists the marker, starts nothing either;
 * 6. `launch` the pass under the record's token, on the standard tier's
 *    model for the account's runtime: the `followup` row of
 *    `routing.stages`, else `routing.models`, else the runtime's default,
 *    the host's layers under the repository's (`stage-model.ts`); the
 *    agent's own model where none names one.
 *
 * Once the launch record ends, this host's next tick writes the follow-up's
 * answer onto the marker (`shared-launches.ts`), where another host reads
 * it. A stale claim the plan names is released first (`release-claims.ts`),
 * and nothing is launched for it in the same tick.
 *
 * A record left pending with its marker posted, by a tick that stopped
 * before the runtime's answer or whose answer was lost, is launched again
 * under the same record, token and marker once the fresh read proves that
 * safe (`retryMarked`); one it disproves is stuck, for a person
 * (`stuck-launches.ts`).
 */
import type {
  ClaimAnswer,
  SharedClaim,
  SharedTarget,
} from "../../../shared/records/shared.ts";
import { localWriter } from "../../../shared/records/writer.ts";
import { carried, returnCarried } from "../station-answer-store.ts";
import { admittedVendor, codexLaunchFields, type Slots } from "../accounts.ts";
import { holding } from "../holding.ts";
import { failureSettings } from "../machine-config.ts";
import { sessionIdFor } from "../session.ts";
import { stageModel } from "../stage-model.ts";
import { readMarkers } from "../followup-marker.ts";
import type { SharedContext } from "../shared-launches.ts";
import {
  type LaunchRecord,
  newRecordId,
  newToken,
  type ReadRecord,
  recordExit,
  writeRecord,
} from "../launches.ts";
import { changedAtField } from "../launch-record-options.ts";
import { retryable, stuckAction } from "../stuck-launches.ts";
import { followupUnreportedNeed } from "../followup-unreported.ts";
import {
  type CloseTabs,
  holdingAfterTabs,
  releaseHeldFollowups,
  withRunTabs,
} from "../followup-run-tabs.ts";
import { pullUrl } from "../forge.ts";
import { narrowedClasses, offeredField } from "../routine-questions.ts";
import {
  type Dispatched,
  dispatched,
  type SessionsReport,
  type Workspace,
} from "../runtime/port.ts";
import { failed, type Outcome } from "../../../shared/outcome.ts";
import { OWNER_EFFECT_MS, OWNER_WAIT } from "../owner-effects.ts";
import { failureText } from "../../../shared/failure-text.ts";
import type {
  Action,
  DispatchSection,
  LaunchOutcome,
  MarkedPr,
  RepoReport,
  RepoTarget,
} from "../types.ts";
import {
  accountBlock,
  admitAccount,
  type ApplyState,
  dropRecord,
  holdRecord,
  workerOverfill,
  RESERVATION_NOT_KEPT,
  launchHeld,
  type Opened,
  openedFor,
  openWithinBudget,
  outOfTime,
  replay,
  rotated,
  waits,
} from "./launch.ts";
import { accountPassDeadlineSec } from "./launch-deadline.ts";
import { applyReleases, isRelease } from "./release-claims.ts";
import {
  joinedWorkspace,
  laneBudgetWait,
  laneCapWait,
  leftBehind,
  type WorkspaceRef,
} from "./followup-lane.ts";
import { currentIso } from "../../../shared/time.ts";

/** What a repository's follow-ups need beyond the apply state. */
export interface FollowupContext {
  section: DispatchSection;
  /** The dispatcher's own login on the forge, whose markers it trusts. */
  login: string | null;
  merged: MarkedPr[];
  /** The runtime's answer read afresh, for the read just before a launch. */
  sessions: () => Promise<SessionsReport>;
  /** Why a person's label stands the dispatcher down from the pull request now, read afresh; `null` when none does, a failure when its labels do not read. */
  holdReason?: (pr: number) => Promise<Outcome<string | null>>;
  /** The shared records the marker is posted and read through. */
  shared: SharedContext;
  /** The runtime's closer of a subject's idle run tabs in one workspace, within the tick's time; absent where the runtime opens none (`followup-run-tabs.ts`). */
  closeTabs?: CloseTabs;
  /** The workspaces of a pull request whose unreportable terminals a person waived (`followup-waivers.ts`); absent when none is. */
  waived?: (pr: number) => ((w: Workspace) => boolean) | undefined;
  /** The repository's configuration as the tick read it, for the standard tier's model (`stage-model.ts`); none keeps the agent's own model. */
  values?: Record<string, unknown>;
}

/** The tier a follow-up's pass runs on, as a drive's pass does. */
const FOLLOWUP_TIER = "standard";

const targetOf = (repo: RepoTarget, pr: number): SharedTarget => ({
  repo: repo.slug,
  pr,
});

function refused(
  action: Action,
  detail: string,
  account: string | null,
): LaunchOutcome {
  return { ...waits(action, detail, account), outcome: "refused" };
}

/** Why a person's label stands the dispatcher down now, or that the labels cannot be read; `null` when neither. */
async function heldNow(
  ctx: FollowupContext,
  pr: number,
): Promise<string | null> {
  if (ctx.holdReason === undefined) return null;
  let hold: Outcome<string | null>;
  try {
    hold = await ctx.holdReason(pr);
  } catch (error) {
    return `its labels cannot be read again: ${failureText(error)}`;
  }
  return hold.ok
    ? hold.value
    : `its labels cannot be read again: ${hold.failure.reason}`;
}

/** The trusted claims, or the reason the fresh read cannot proceed. */
async function claimsAfterHold(
  repo: RepoTarget,
  ctx: FollowupContext,
  pr: number,
): Promise<SharedClaim[] | string> {
  const hold = await heldNow(ctx, pr);
  if (hold !== null) return hold;
  const claims = await ctx.shared.records.list(targetOf(repo, pr), "followup");
  return claims.ok
    ? claims.value.filter((c) => c.trusted)
    : claims.failure.reason;
}

/** Why the follow-up must stand down now: a person's label, or a marker already on the pull request; `null` when neither. */
async function standsDown(
  repo: RepoTarget,
  ctx: FollowupContext,
  pr: number,
): Promise<string | null> {
  const claims = await claimsAfterHold(repo, ctx, pr);
  if (typeof claims === "string") return claims;
  return claims.length > 0
    ? "a follow-up marker is already on the pull request"
    : null;
}

/** Why the follow-up must not be started now; `null` when nothing changed. */
async function changed(
  repo: RepoTarget,
  ctx: FollowupContext,
  pr: number,
): Promise<string | null> {
  const claims = await claimsAfterHold(repo, ctx, pr);
  if (typeof claims === "string") return claims;
  const [first] = claims;
  if (first !== undefined)
    return `a follow-up marker appeared since the plan read it (comment ${first.id} by ${first.login})`;
  let sessions: SessionsReport;
  try {
    sessions = await ctx.sessions();
  } catch (error) {
    return `the runtime cannot be read again: ${failureText(error)}`;
  }
  const held = holding(sessions, (w) => w.prs.includes(pr), ctx.waived?.(pr));
  if (held.kind === "unknown") return held.reason;
  return held.kind === "running"
    ? `a session started for it since the plan read it: ${held.workspaces.map((w) => w.path).join(", ")}`
    : null;
}

/** The pull request's workspace: the one joined to it, else one opened at the merge commit within the follow-ups' lane. */
async function workspaceFor(
  state: ApplyState,
  repo: RepoTarget,
  pr: MarkedPr,
  named: Dispatched,
  joined: WorkspaceRef | undefined,
): Promise<Opened> {
  if (joined !== undefined) return { workspace: joined };
  return openWithinBudget(
    state,
    repo,
    {
      pr: pr.number,
      head: pr.head,
      purpose: "followup",
      ...(pr.headOid === undefined ? {} : { headOid: pr.headOid }),
      ...(pr.mergeOid === undefined ? {} : { mergeOid: pr.mergeOid }),
      dispatched: named,
    },
    true,
  );
}

/** Why the follow-ups' lane holds this one back, and on what; `null` when it may go on to admission. */
function laneHolds(
  state: ApplyState,
  repo: RepoTarget,
  action: Action,
  read: { sessions: SessionsReport; joined: WorkspaceRef | undefined },
): LaunchOutcome | null {
  const { joined } = read;
  const cap = laneCapWait(state, read.sessions, repo.slug);
  if (cap !== null) return { ...waits(action, cap), waitsOn: "lane-cap" };
  // A joined workspace needs no open, so the lane's budget does not hold it.
  const budget = joined === undefined ? laneBudgetWait(state) : null;
  return budget === null
    ? null
    : { ...waits(action, budget), waitsOn: "lane-budget" };
}

/**
 * Post the marker for a held record and read it back: `null` when this
 * record's marker is the earliest trusted one, else why nothing starts.
 * A marker that loses, or whose read-back fails, is deleted and its record
 * removed; one that cannot be deleted ends its record failed, so the next
 * tick reports a failed follow-up for a person to settle.
 */
export async function claim(
  state: ApplyState,
  repo: RepoTarget,
  ctx: FollowupContext,
  record: LaunchRecord & { pr: number },
): Promise<string | null> {
  const claimed = await ctx.shared.records.claim(
    targetOf(repo, record.pr),
    {
      stage: "followup",
      pr: record.pr,
      run: "tick",
      action: "followup",
      record: record.id,
      host: ctx.shared.host,
      owner: ctx.shared.owner,
      writer: localWriter(ctx.shared.records.medium, ctx.login),
    },
    ctx.shared.rule,
  );
  if (!claimed.ok) {
    dropRecord(state, record);
    return `the follow-up marker could not be posted: ${claimed.failure.reason}`;
  }
  const seen = claimed.value;
  if (seen.kind === "held") {
    dropRecord(state, record);
    return `marker comment ${seen.by.id} holds the follow-up`;
  }
  const posted = seen.id;
  record.marker = posted;
  writeRecord(record, state.root);
  if (seen.kind === "holds") return null;
  return relinquish(state, repo, ctx, record, posted, lostWhy(seen, posted));
}

/** Why a posted marker that does not hold the follow-up stands down. */
function lostWhy(seen: ClaimAnswer, posted: number): string {
  if (seen.kind === "unreadable")
    return `the markers could not be read back after posting: ${seen.reason}`;
  if (seen.kind === "missing")
    return `the read-back does not list the posted marker (comment ${posted})`;
  if (seen.kind === "earlier")
    return `an earlier marker (comment ${seen.by.id} by ${seen.by.login}) claimed it first; this one stands down`;
  return `the posted marker (comment ${posted}) no longer names this record`;
}

/**
 * Give a record's posted marker back: the marker is deleted and the record
 * removed, so nothing starts and no slot stays held. A marker that cannot be
 * deleted ends its record failed, so the next tick reports a failed follow-up
 * for a person to settle. Returns why nothing started.
 */
async function relinquish(
  state: ApplyState,
  repo: RepoTarget,
  ctx: FollowupContext,
  record: LaunchRecord,
  posted: number,
  why: string,
): Promise<string> {
  const permit =
    record.stewardResume === undefined
      ? undefined
      : state.ownerPermits?.get(repo.slug);
  const deleted =
    permit !== undefined && !(await permit("steward"))
      ? failed("not-released", OWNER_WAIT)
      : await ctx.shared.records.release(
          targetOf(repo, Number(record.pr)),
          posted,
          permit === undefined
            ? undefined
            : { timeoutSec: OWNER_EFFECT_MS / 1_000 },
        );
  if (deleted.ok) {
    dropRecord(state, record);
    return why;
  }
  recordExit(
    record.id,
    { at: currentIso(), code: null, signal: null },
    state.root,
  );
  return `${why}; its own marker (comment ${posted}) could not be deleted (${deleted.failure.reason}), so its record ends failed`;
}

/** The launch record of a follow-up, before it holds its slot. */
function newFollowupRecord(
  state: ApplyState,
  repo: RepoTarget,
  pr: MarkedPr,
  ctx: FollowupContext,
  slots: Slots,
  workspace: { id: string; path: string },
  named: { id: string; mark: string },
  action: Pick<Action, "facts" | "standing">,
): LaunchRecord & { pr: number } {
  return {
    version: 1,
    id: named.id,
    mark: named.mark,
    token: newToken(),
    action: "followup",
    ...(ctx.shared.owner ? {} : { followupOwner: false }),
    repo: repo.slug,
    repoPath: repo.path,
    pr: pr.number,
    item: null,
    account: slots.account.name,
    vendor: admittedVendor(slots.account),
    configDir: slots.account.configDir,
    wallBackoffMs: state.machine.wallBackoffMs,
    ...(state.machine.failures?.startupThreshold === undefined
      ? {}
      : { startupFailureThreshold: state.machine.failures.startupThreshold }),
    passTimeoutSec: accountPassDeadlineSec(slots.account, state),
    ...codexLaunchFields(state.codexOptIn),
    replaces: null,
    // A run again of a follow-up that died or stopped on a routine question says so in its facts: a second failure is a person's.
    facts: action.facts ?? `merged ${pr.mergedAt}`,
    // The change a follow-up acts on is its pull request's merge.
    ...changedAtField(pr.mergedAt),
    createdAt: currentIso(),
    workspace,
    attempts: [],
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: ctx.section.followupCommand,
    marker: null,
    sessionId: sessionIdFor(admittedVendor(slots.account)),
    routineTags: true,
    ...offeredField(ctx.section.followupRoutine),
    followupWithinMs: ctx.section.followupWithinMs,
    // `failures.rerun_died` as it is now; only `0`, which turns the run again off, is kept.
    ...(failureSettings(state.machine).rerunDied === 0 ? { rerunDied: 0 } : {}),
    ...(action.standing === undefined ? {} : { standing: action.standing }),
    ...carried(repo.slug, `PR #${pr.number}`, named.id),
  };
}

/** One planned follow-up, through its fresh read, admission, workspace, marker and launch. */
async function launchOne(
  state: ApplyState,
  repo: RepoTarget,
  action: Action,
  ctx: FollowupContext,
): Promise<LaunchOutcome> {
  const late = outOfTime(state);
  if (late !== null) return waits(action, late, null, "tick-deadline");
  const pr = ctx.merged.find((m) => `PR #${m.number}` === action.target);
  if (pr === undefined)
    return waits(action, "the merged pull request is not in this tick's read");
  const before = await changed(repo, ctx, pr.number);
  if (before !== null) return waits(action, before);
  const read = await joinedWorkspace(ctx.sessions, pr.number);
  if ("failed" in read)
    return waits(
      action,
      `the runtime's sessions could not be listed again, so whether a workspace is joined to it cannot be told: ${read.failed}`,
    );
  const held = laneHolds(state, repo, action, read);
  if (held !== null) return held;
  const admitted = await admitAccount(state, repo.slug, action);
  if ("outcome" in admitted) return admitted.outcome;
  const { slots } = admitted;
  const id = newRecordId();
  const named = dispatched("followup", `#${pr.number}`, id);
  const opened = await openedFor(
    state,
    action,
    slots,
    workspaceFor(state, repo, pr, named, read.joined),
  );
  if ("outcome" in opened) return opened.outcome;
  const after = await changed(repo, ctx, pr.number);
  if (after !== null)
    return leftBehind(
      waits(action, after, slots.account.name),
      opened.detached,
    );
  const record = newFollowupRecord(
    state,
    repo,
    pr,
    ctx,
    slots,
    opened.workspace,
    { id, mark: named.mark },
    action,
  );
  const model = stageModel(
    ctx.values,
    record.vendor,
    "followup",
    FOLLOWUP_TIER,
  );
  if (model.ok) record.model = model.value;
  const outcome = await claimAndLaunch(state, repo, action, ctx, record, slots);
  return leftBehind(
    model.ok
      ? outcome
      : {
          ...outcome,
          detail:
            outcome.outcome === "launched" || outcome.outcome === "retried"
              ? `${outcome.detail}; ${model.failure.reason}, so the pass runs on the agent's own model`
              : `${outcome.detail}; ${model.failure.reason}`,
        },
    opened.detached,
  );
}

/** A launch's outcome, saying what started: a headless pass, and the account and directory it is bound to. */
function headless(outcome: LaunchOutcome, record: LaunchRecord): LaunchOutcome {
  if (outcome.outcome !== "launched" && outcome.outcome !== "retried")
    return outcome;
  return {
    ...outcome,
    detail: `a headless follow-up pass bound to account ${record.account} (${record.configDir}): ${outcome.detail}`,
  };
}

/** Hold the record, claim on the forge, launch: the deadline is checked before the claim and before the launch. */
async function claimAndLaunch(
  state: ApplyState,
  repo: RepoTarget,
  action: Action,
  ctx: FollowupContext,
  record: LaunchRecord & { pr: number },
  slots: Slots,
): Promise<LaunchOutcome> {
  const name = slots.account.name;
  const before = outOfTime(state);
  if (before !== null) {
    returnCarried(record.id, state.root);
    return waits(action, before, name, "tick-deadline");
  }
  if (!holdRecord(state, record, slots)) {
    returnCarried(record.id, state.root);
    return refused(action, RESERVATION_NOT_KEPT, name);
  }
  const overfull = workerOverfill(state, slots);
  if (overfull !== null) {
    dropRecord(state, record);
    returnCarried(record.id, state.root);
    return waits(action, overfull, name, "accounts");
  }
  const lost = await claim(state, repo, ctx, record);
  if (lost !== null) {
    returnCarried(record.id, state.root);
    return refused(action, lost, name);
  }
  const after = outOfTime(state);
  if (after === null) return headless(await launchHeld(state, record), record);
  // Past the deadline nothing launches: the claim goes back rather than wait on a later tick's replay.
  const gone = await relinquish(
    state,
    repo,
    ctx,
    record,
    record.marker as number,
    after,
  );
  returnCarried(record.id, state.root);
  return waits(action, gone, name, "tick-deadline");
}

/**
 * A follow-up record that holds its slot with no marker and no attempt: a
 * tick died between writing it and recording its marker, so nothing was ever
 * started under it. A marker posted in that interval is on the forge and names
 * the record, so the forge is read first: that marker is given back with the
 * record, and a forge that cannot be read leaves the record for the next tick.
 * Otherwise it would hold an account slot for good.
 */
async function dropUnmarked(
  state: ApplyState,
  repo: RepoTarget,
  ctx: FollowupContext,
): Promise<Set<number>> {
  const unsettled = new Set<number>();
  const unmarked = state.records.filter(
    (r) =>
      r.record.action === "followup" &&
      r.record.stewardResume === undefined &&
      r.record.repo === repo.slug &&
      r.record.marker === null &&
      r.record.attempts.length === 0 &&
      r.state.kind === "pending",
  );
  for (const r of unmarked) {
    const pr = r.record.pr;
    if (pr === null) {
      dropRecord(state, r.record);
      continue;
    }
    const markers = await readMarkers(ctx.shared.records, repo.slug, pr);
    if ("unreadable" in markers) {
      unsettled.add(pr);
      continue;
    }
    const own = markers.find(
      (m) => m.run.kind === "tick" && m.run.record === r.record.id,
    );
    if (own === undefined) dropRecord(state, r.record);
    else
      await relinquish(
        state,
        repo,
        ctx,
        r.record,
        own.id,
        "a marker posted before the record was written down",
      );
  }
  return unsettled;
}

/**
 * Why a marked record's replay waits (`wait`, with the `workspace` whose
 * unreportable terminals hold it, when that is the reason), or can never be
 * proven safe (`never`); `null` when it may go ahead.
 */
type ReplaySafety =
  | { wait: string; workspace?: string }
  | { never: string }
  | null;

type Marked = LaunchRecord & { pr: number; marker: number };

/**
 * The fresh read a marked record's replay needs: no hold on the pull
 * request, the record's own marker still the earliest trusted one, naming
 * it and carrying no end, a workspace still joined to the pull request, and no session joined to it. A read
 * that fails waits; one that finds otherwise can never prove the replay
 * safe.
 */
async function replaySafety(
  repo: RepoTarget,
  ctx: FollowupContext,
  record: Marked,
  runTabs: string[],
): Promise<ReplaySafety> {
  const hold = await heldNow(ctx, record.pr);
  if (hold !== null) return { wait: hold };
  const claims = await ctx.shared.records.list(
    targetOf(repo, record.pr),
    "followup",
  );
  if (!claims.ok) return { wait: claims.failure.reason };
  const lost = markerLost(record, claims.value);
  if (lost !== null) return { never: lost };
  return sessionsFree(ctx, record, runTabs);
}

/** Why the record's own marker no longer holds its follow-up for it; `null` while it does. */
function markerLost(
  record: Marked,
  claims: readonly SharedClaim[],
): string | null {
  const [first] = claims.filter((c) => c.trusted);
  const own = `its marker (comment ${record.marker})`;
  if (first === undefined) return `${own} is gone from the pull request`;
  if (first.id !== record.marker)
    return `${own} is no longer the earliest trusted one (comment ${first.id} by ${first.login} is)`;
  if (!first.says.ok || first.says.value.record !== record.id)
    return `${own} no longer names this record`;
  return first.says.value.end === null ? null : `${own} already carries an end`;
}

/**
 * Whether no session is joined to the pull request, read afresh once the
 * idle run tabs its earlier runs left are closed; each tab looked at is
 * added to `runTabs`.
 */
async function sessionsFree(
  ctx: FollowupContext,
  record: Marked,
  runTabs: string[],
): Promise<ReplaySafety> {
  const settled = ctx.waived?.(record.pr);
  const read = await holdingAfterTabs(
    ctx.sessions,
    record.pr,
    ctx.closeTabs,
    undefined,
    settled,
  );
  runTabs.push(...read.lines);
  const { sessions, held } = read;
  if (held.kind === "unknown")
    return held.workspace === undefined
      ? { wait: held.reason }
      : { wait: held.reason, workspace: held.workspace };
  const unread = unreadTerminals(sessions, record.pr, settled);
  if (unread !== null) return unread;
  if (held.kind === "running")
    return {
      never: `a session is joined to its pull request: ${held.workspaces.map((w) => w.path).join(", ")}`,
    };
  if (
    sessions?.ok &&
    !sessions.workspaces.some(
      (w) => w.path === record.workspace?.path && w.prs.includes(record.pr),
    )
  )
    return {
      never:
        "its recorded workspace is no longer joined to the merged pull request",
    };
  return null;
}

/**
 * A terminal the runtime cannot report beside a joined workspace is an
 * uncertainty, not a verdict, even when a reported agent is working: wait
 * for it to clear rather than marking the record never replayable.
 */
function unreadTerminals(
  sessions: Awaited<ReturnType<typeof holdingAfterTabs>>["sessions"],
  pr: number,
  settled?: (w: Workspace) => boolean,
): ReplaySafety | null {
  const unread = sessions?.ok
    ? sessions.workspaces.find(
        (w) =>
          w.prs.includes(pr) &&
          w.unverifiableTerminals > 0 &&
          settled?.(w) !== true,
      )
    : undefined;
  if (unread === undefined) return null;
  return {
    wait: `workspace ${unread.path} has ${unread.unverifiableTerminals} terminal(s) whose agents the runtime cannot report${unread.unverifiableReason === undefined ? "" : `: ${unread.unverifiableReason}`}`,
    workspace: unread.path,
  };
}

/** Whether a read record is a pending follow-up of `repo` with its marker posted. */
function isMarkedPending(
  r: ReadRecord,
  repo: RepoTarget,
): r is ReadRecord & { record: Marked } {
  return (
    r.record.action === "followup" &&
    r.record.repo === repo.slug &&
    r.record.pr !== null &&
    r.record.marker !== null &&
    r.state.kind === "pending"
  );
}

/**
 * Replay the launch of each pending follow-up of `repo` whose marker is
 * posted, under its own record, token and marker, once `replaySafety` and
 * the account allow it; the wrapper's claim on the record keeps a launch
 * that did start meanwhile from running twice. One the fresh read can never
 * prove safe is marked so (`noReplay`) and notified in this tick. Returns
 * the pull requests such a record holds, by the record, which no new
 * follow-up starts for.
 */
async function retryMarked(
  state: ApplyState,
  repo: RepoTarget,
  report: RepoReport,
  ctx: FollowupContext,
): Promise<Map<number, string>> {
  const held = new Map<number, string>();
  const marked = state.records.filter((r) => isMarkedPending(r, repo));
  for (const r of marked) {
    const { record } = r;
    held.set(record.pr, record.id);
    if (record.stewardResume !== undefined) continue;
    if (!retryable(record)) continue;
    const action = { target: `PR #${record.pr}`, stage: "followup" } as Action;
    if (ctx.section.followupCommand === null) {
      report.launches.push({
        ...waits(
          action,
          `no dispatch.followup_command, and the follow-up stage is off on this host: the pending launch of ${record.id} is not replayed while follow-ups are off`,
          record.account,
        ),
        record: record.id,
      });
      continue;
    }
    const runTabs: string[] = [];
    const safety = await replaySafety(repo, ctx, record, runTabs);
    if (safety !== null && "never" in safety) {
      const never = withRunTabs(safety.never, runTabs.join("; "));
      record.noReplay = never;
      writeRecord(record, state.root);
      report.actions.push(stuckAction(repo.slug, r, never));
      report.launches.push({
        ...refused(
          action,
          `the pending launch of ${record.id} is never replayed: ${never}`,
          record.account,
        ),
        record: record.id,
      });
      continue;
    }
    if (safety?.workspace !== undefined)
      unreportedNeed(report, repo.slug, record, ctx.section.followupCommand, {
        reason: safety.wait,
        workspace: safety.workspace,
      });
    const blocked =
      safety === null
        ? await accountBlock(state, record)
        : { detail: safety.wait, waitsOn: "admission" as const };
    const current = underCurrentPolicy(record, ctx);
    const outcome = await replay(state, current, action, blocked);
    const replayed = headless(outcome, record);
    report.launches.push({
      ...replayed,
      detail: withRunTabs(replayed.detail, runTabs.join("; ")),
    });
  }
  return held;
}

/** The record to replay: its routine classes narrowed to what the repository's policy names now. */
function underCurrentPolicy(record: Marked, ctx: FollowupContext): Marked {
  const classes = narrowedClasses(
    record.routineClasses,
    ctx.section.followupRoutine,
  );
  const { routineClasses: _stored, ...rest } = record;
  return classes === undefined ? rest : { ...rest, routineClasses: classes };
}

/**
 * A replay held only by a joined workspace's unreportable terminals is a
 * person's need naming that workspace, as a fresh follow-up's is: the
 * pending record otherwise waits each tick with nothing on the line. Raised
 * once per pull request and workspace in the report.
 */
function unreportedNeed(
  report: RepoReport,
  slug: string,
  record: Marked,
  command: string,
  held: { reason: string; workspace: string },
): void {
  const target = `PR #${record.pr}`;
  const raised = report.actions.some(
    (a) =>
      a.stage === "notify" &&
      a.target === target &&
      a.evidence.workspace === held.workspace,
  );
  if (raised) return;
  const pr = { number: record.pr, url: pullUrl(slug, record.pr) };
  const wanted = `launch record ${record.id}'s follow-up is pending with its marker posted, and its launch is replayed`;
  report.actions.push(
    followupUnreportedNeed(
      slug,
      pr,
      record.command ?? command,
      wanted,
      true,
    )(held.workspace, held.reason),
  );
}

/** `--apply` for one repository's follow-ups. */
export async function applyFollowups(
  state: ApplyState,
  repo: RepoTarget,
  report: RepoReport,
  ctx: FollowupContext,
): Promise<void> {
  await applyReleases(state, repo, report, ctx);
  await releaseHeldFollowups(
    report,
    ctx.sessions,
    ctx.closeTabs,
    () => outOfTime(state),
    {
      standsDown: (pr) => standsDown(repo, ctx, pr),
      ...(ctx.waived === undefined ? {} : { waived: ctx.waived }),
      need: (launch, workspace, reason) =>
        followupUnreportedNeed(
          repo.slug,
          {
            number: Number(launch.target.replace(/\D/g, "")),
            url: pullUrl(repo.slug, Number(launch.target.replace(/\D/g, ""))),
          },
          ctx.section.followupCommand ?? "",
          launch.reason,
          false,
          launch,
        )(workspace, reason),
    },
  );
  const wanted = report.actions.filter(
    (a) => a.stage === "followup" && !isRelease(a),
  );
  const unsettled = await dropUnmarked(state, repo, ctx);
  const held = await retryMarked(state, repo, report, ctx);
  for (const action of rotated(state, wanted, "targets")) {
    const pr = Number(action.target.replace(/\D/g, ""));
    const holder = held.get(pr);
    if (unsettled.has(pr))
      report.launches.push(
        waits(
          action,
          "an unmarked record's marker could not be read; it is reconciled first",
        ),
      );
    else if (holder !== undefined)
      report.launches.push(
        waits(action, `launch record ${holder} still holds its follow-up`),
      );
    else {
      const launched = await launchOne(state, repo, action, ctx);
      report.launches.push({
        ...launched,
        detail: withRunTabs(launched.detail, action.evidence.runTabs),
      });
    }
  }
}
