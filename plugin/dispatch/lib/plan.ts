/**
 * The plan: what the records want, minus what the runtime reports running.
 * Every item or pull request gets at most one action, naming the record
 * that wants it and its evidence. A target the tick cannot place (a record
 * it could not read, a runtime answer it cannot trust, a workspace whose
 * terminals the runtime cannot read) is reported and never planned. The
 * pickups' part is `plan-pickups.ts`, the follow-ups' `plan-followups.ts`.
 *
 * A notification is planned whatever sessions run for its target: telling
 * a person never competes with a session, so only a runtime answer it
 * cannot trust leaves it out.
 *
 * A pull request a person's `hold` label stands the dispatcher down from
 * gets no action of any stage: each one the records want is reported as
 * held instead, and planned again once the label is gone.
 *
 * A pull request held behind another in a serialized change area
 * (`contention.ts`) gets no re-arm, takeover or re-drive: each is reported
 * as `held: serialized behind #N in <area>`, and the group's leader is
 * planned as any pull request is. A pull request whose place in a group
 * cannot be told this tick gets none either, reported as unplaced. Its
 * notifications go on: a hold keeps the dispatcher's own launches off,
 * not a person's view of the pull request.
 *
 * Where another host dispatches the repository too, its launch claims are
 * read beside this host's launch records (`shared-launches.ts`): a drive
 * another host's claim holds is reported as held by that host and never
 * started here; a refusal, a re-drive of the same change or an arm at the
 * same head it made counts as this host's would; and a silent driver its
 * launch started is taken over from here. Claims that cannot be read leave
 * the pull request unplaced.
 *
 * A silent driver that no launch record and no launch claim started is taken
 * over when it ran on this host and this host shows its run ended
 * (`driverGone`, `sources/silent-driver.ts`), a re-drive the pull request's
 * recovery budget counts, when a person's rearm request asks for its drive,
 * or when the repository clone's drive doctor reads
 * its holder `DEAD` or `WEDGED` (`sources/doctor.ts`); otherwise it is
 * reported with the doctor's reading. `drive.ts --take-over` decides whether
 * a takeover is admitted.
 */
import { type DriveHold, driveHold, factsOf } from "./actions/drive-hold.ts";
import { withArmedHolds } from "./armed-carriers.ts";
import { type BoardRead, readyActions } from "./board.ts";
import { type Contention, heldReason } from "./contention.ts";
import { holding, liveAgents } from "./holding.ts";
import type { FollowupOutcome } from "./followup-outcomes.ts";
import type { FollowupRelease } from "./followup-releases.ts";
import { planDrift } from "./expectations.ts";
import type { ReadRecord } from "./launches.ts";
import { driveReportEvidence, stoppingLaunch } from "./drive-report-need.ts";
import { parkNotice, stopNotice, unreportedNotice } from "./notices.ts";
import { goneUnlaunched } from "./recovery-facts.ts";
import { automationStartBlock } from "./automation.ts";
import { backingOff } from "./infra-backoff.ts";
import { retryWaiting } from "./repeated-ends.ts";
import { conflictNote } from "./sources/ledger-probe.ts";
import { requestedTree, workspaceOfTree } from "./stall-tree.ts";
import { planFollowups } from "./plan-followups.ts";
import { planPickups } from "./plan-pickups.ts";
import type { TreeReader } from "./pickup-tree.ts";
import {
  type DriveClaims,
  type ForeignHold,
  foreignHold,
} from "./shared-launches.ts";
import { failed, type Outcome } from "../../shared/outcome.ts";
import type { SharedClaim } from "../../shared/records/shared.ts";
import { readFailureOf } from "./read-failures.ts";
import { type HolderReadings, orphanTakeover } from "./sources/doctor.ts";
import { UNCLAIMED_AFTER_MS } from "./machine-config.ts";
import { planStuck } from "./stuck-launches.ts";
import {
  type StrandedHold,
  mergedDrive,
  strandedByClaim,
  strandedByRecord,
} from "./stranded-holds.ts";
import type { StalledPrInput } from "./stalled-pr.ts";
import type { SessionsReport, Workspace } from "./runtime/port.ts";
import type {
  Action,
  ClaimedItem,
  DispatchSection,
  DrivenPr,
  Evidence,
  HolderReading,
  LedgerClass,
  MarkedPr,
  NotifyCause,
  PrOpenMove,
  RepoReport,
  Running,
  Stage,
  Unplaced,
  WantedItem,
} from "./types.ts";

export interface PlanInput {
  values?: Record<string, unknown>;
  /** The repository's checkout, where the label taxonomy the size facet reads is. */
  root?: string;
  /** The repository's `owner/name`. */
  slug: string;
  baseHead?: string;
  redBaseClusters?: import("./red-base.ts").RedBase[];
  redBaseProblem?: string;
  /** The board read: the converged pull requests it placed, notified as they enter Ready to merge. */
  board?: BoardRead;
  section: DispatchSection;
  pickups: WantedItem[];
  /** The items the factory identity claimed; `null` when they could not be read. */
  claimed: ClaimedItem[] | null;
  drives: DrivenPr[];
  merged: MarkedPr[];
  /** The follow-ups' outcome records, by pull request. */
  outcomes: ReadonlyMap<number, FollowupOutcome>;
  /** The stale follow-up claims this host released, by pull request. */
  releases?: ReadonlyMap<number, FollowupRelease>;
  /** The launch records whose follow-up marker a tick released as a retry (`settledEnds`). */
  retried?: ReadonlySet<string>;
  /** Why runs again of the follow-ups the host failed are held (`rerun-gate.ts`); `null` or absent while the host's health check passes. */
  rerunsHeld?: string | null;
  /** The launch records of follow-ups whose spent pending arm the tick read again as settled (`arm-reread.ts`). */
  armsSettled?: ReadonlySet<string>;
  /** The unreportable terminals a person waived for a merged pull request's follow-up, by pull request and workspace (`followup-waivers.ts`). */
  terminalWaivers?: import("./followup-waivers.ts").TerminalWaivers;
  sessions: SessionsReport;
  /** Each pull request's creation time; a pickup's pull request is one created after its launch. */
  created?: ReadonlyMap<number, string>;
  /** This machine's launch records for the repository. */
  launches: ReadRecord[];
  /** Since when each claimed item has been idle (the idle clock). */
  idleSince: ReadonlyMap<string, number>;
  /** First tick in the current run of unread open pull requests. */
  prUnreadSince?: number;
  /** The items whose pickup launches apart from other items (`keptApartKeys`). */
  scopedItems?: ReadonlySet<string>;
  /** The pull requests that carry a person's `hold` label. */
  held?: ReadonlySet<number>;
  /** Under `only_labeled`: the pull requests read and found labelled. An action on any other pull request is withheld. */
  inScope?: ReadonlySet<number>;
  /** The pull requests serialization holds, or cannot place, this tick. */
  serialized?: Pick<Contention, "held" | "unplaced">;
  /** The shared records read this tick: this host, and each drive's launch claims (`shared-launches.ts`). */
  shared?: { host: string; drives: DriveClaims; owner?: boolean };
  /** Each pull request's lock holder as this clone's drive doctor reads it, where a silent drive had it read (`sources/doctor.ts`). */
  holders?: HolderReadings;
  /** The machine file's `unclaimed_after`: past it, a launch answered as started that no wrapper claimed is stuck. */
  unclaimedAfterMs?: number;
  /** What tells a stalled pickup's finished work (`stalled-pr.ts`). */
  prOpen?: StalledPrInput;
  conditionalHolds?: import("./person-pickup-holds.ts").PersonPickupHold[];
  /** Reads a stalled pickup's tree for the work it left (`pickup-relaunch.ts`). */
  trees?: TreeReader;
  /** `false` defers batching until after `priorities.enforce`; a function supplies `batchPickups` options. */
  batch?:
    | false
    | ((
        actions: readonly Action[],
      ) => import("./queue-batch.ts").BatchOptions | undefined);
  nowMs: number;
}

type Plan = Pick<
  RepoReport,
  "actions" | "running" | "unplaced" | "quiet" | "redBase"
> & {
  /** The claimed items idle this tick, for the idle clock. */
  idleNow: string[];
  /** The claimed items whose clock is left as it is. */
  idleKeep: string[];
  /** The stalled pickups' items to move to `pr_open`. */
  moves: PrOpenMove[];
  /** The actions a `hold` label kept off. */
  held: Array<{
    target: string;
    stage: Stage;
    reason: string;
    cause?: NotifyCause;
  }>;
  /** The targets `only_labeled` withheld actions from: their notice records stand. */
  withheld: string[];
  /** The re-arms, takeovers and re-drives a serialized area's hold kept off. */
  serialHeld: Array<{ target: string; stage: Stage; reason: string }>;
};

/** The ledger classes that need nothing from the tick but a line in the report. */
const QUIET: ReadonlySet<LedgerClass> = new Set([
  "driven",
  "done",
  "stopped-by-person",
  "refused",
]);

/** The ledger classes a person must settle: notified, never re-armed. */
const NOTIFY: ReadonlyMap<LedgerClass, NotifyCause> = new Map([
  ["stopped-unknown", "stopped-unknown"],
  ["parked", "parked"],
  ["needs-person", "needs-person"],
  ["silent", "needs-person"],
] as const);

export function planTick(input: PlanInput): Plan {
  const { sessions } = input;
  const plan: Plan = {
    ...planPickups(withArmedHolds(input)),
    held: [],
    withheld: [],
    serialHeld: [],
  };

  /**
   * One wanted stage for one target, minus what is running. Where the
   * listing read but a workspace joined to the target has terminals the
   * runtime cannot report, a notification still goes out, as beside a
   * running session, and a launch becomes the need `recover` frames, when
   * one is given; anything else, and anything while the listing itself does
   * not read, is unplaced.
   */
  function want(
    action: Action,
    joined: (w: Workspace) => boolean,
    recover?: Recover,
    settled?: (w: Workspace) => boolean,
  ): void {
    const held = holding(sessions, joined, settled);
    if (held.kind === "unknown") {
      const need = unreportedAction(action, held, recover);
      if (need !== null) {
        plan.actions.push({
          ...need,
          evidence: { ...need.evidence, unreportedSessions: held.reason },
        });
        return;
      }
      plan.unplaced.push({
        target: action.target,
        record: "runtime",
        reason: held.reason,
      });
      return;
    }
    if (held.kind === "running" && action.stage !== "notify") {
      plan.running.push({
        target: action.target,
        stage: action.stage,
        reason: `a session is running for it: ${liveAgents(held.workspaces)}`,
        evidence: { workspaces: held.workspaces.map((w) => w.path).join(", ") },
      } satisfies Running);
      return;
    }
    const evidence =
      held.kind === "running"
        ? { runningSessions: liveAgents(held.workspaces) }
        : held.evidence === null
          ? null
          : { finishedSessions: held.evidence };
    plan.actions.push(
      evidence === null
        ? action
        : { ...action, evidence: { ...action.evidence, ...evidence } },
    );
  }

  // A pull request in both populations merged between the two reads: the
  // merged state wins, so it gets its follow-up and no re-arm.
  const mergedNumbers = new Set(input.merged.map((m) => m.number));
  for (const pr of input.drives.filter((d) => !mergedNumbers.has(d.number)))
    planDrive(input, pr, plan, want);
  // A merged pull request's drive no launch acts on, but a launch of unknown
  // process still holds its account's slot.
  for (const pr of input.merged)
    raiseStranded(
      strandedByRecord(
        input.slug,
        mergedDrive(pr),
        input.launches,
        input.nowMs,
      ),
      want,
    );

  const command = input.section.followupCommand;
  if (command !== null)
    planFollowups(
      {
        slug: input.slug,
        command,
        merged: input.merged,
        launches: input.launches,
        outcomes: input.outcomes,
        host: input.shared?.host ?? null,
        sessions,
        staleAfterMs: input.section.followupStaleAfterMs,
        releases: input.releases ?? new Map(),
        owner: input.shared?.owner ?? true,
        retried: input.retried ?? new Set(),
        rerunsHeld: input.rerunsHeld ?? null,
        terminalWaivers: input.terminalWaivers,
        ...(input.armsSettled === undefined
          ? {}
          : { armsSettled: input.armsSettled }),
        nowMs: input.nowMs,
      },
      plan,
      want,
    );

  // The running stages that drift from their expectation, once the waiting
  // notifications are known: one stands in for the other.
  const drift = planDrift({
    slug: input.slug,
    section: input.section,
    launches: input.launches,
    sessions,
    created: input.created ?? new Map(),
    itemStates: new Map([
      ...input.pickups.map((p) => [p.key, p.state] as const),
      ...(input.claimed ?? []).map((c) => [c.key, c.state] as const),
    ]),
    waiting: new Set(
      plan.actions
        .filter((a) => a.cause === "waiting")
        .map((a) => String(a.evidence.record)),
    ),
    nowMs: input.nowMs,
  });
  plan.actions.push(...drift.actions);
  plan.running.push(...drift.running);
  plan.actions.push(...readyActions(input.slug, input.board, plan.actions));
  // A pending record no tick launches again waits on a person.
  plan.actions.push(
    ...planStuck(input.slug, input.launches, {
      nowMs: input.nowMs,
      unclaimedAfterMs: input.unclaimedAfterMs ?? UNCLAIMED_AFTER_MS,
      sessions,
    }),
  );
  holdBack(plan, input.held ?? new Set(), input.inScope);
  if (input.serialized !== undefined) serialBack(plan, input.serialized);
  return plan;
}

/**
 * Move each drive's re-arm (a takeover and a re-drive among them) on a pull
 * request serialization holds out of the plan, into its report; one on a
 * pull request whose place serialization cannot tell this tick is unplaced.
 */
function serialBack(
  plan: Pick<Plan, "actions" | "serialHeld" | "unplaced">,
  serialized: Pick<Contention, "held" | "unplaced">,
): void {
  const kept: Action[] = [];
  for (const action of plan.actions) {
    const pr = /^PR #(\d+)$/.exec(action.target);
    const n = pr === null || action.stage !== "rearm" ? null : Number(pr[1]);
    const why = n === null ? undefined : serialized.unplaced.get(n);
    const hold = n === null ? undefined : serialized.held.get(n);
    if (why !== undefined)
      plan.unplaced.push({
        target: action.target,
        record: "forge",
        reason: why,
      });
    else if (hold !== undefined)
      plan.serialHeld.push({
        target: action.target,
        stage: action.stage,
        reason: `${heldReason(hold)}; without it the tick would ${action.takeover === undefined ? "rearm" : "take over"}: ${action.reason}`,
      });
    else kept.push(action);
  }
  plan.actions = kept;
}

/**
 * Move every action on a pull request a `hold` label carries out of the
 * plan, into its report. Under `only_labeled` (`inScope` given) an action
 * on a pull request not positively known to be labelled is withheld, so a
 * listing that failed or never held the pull request leaves it alone. A
 * merged pull request's hold, whether set before the merge or after it,
 * stands its follow-up down until a person releases it, and its reason says
 * so: the line shows it as a held follow-up, apart from the open pull
 * requests a hold keeps off.
 */
export function holdBack(
  plan: Pick<Plan, "actions" | "held"> & { withheld?: string[] },
  held: ReadonlySet<number>,
  inScope?: ReadonlySet<number>,
): void {
  if (held.size === 0 && inScope === undefined) return;
  const targets = new Set([...held].map((n) => `PR #${n}`));
  const scoped =
    inScope === undefined ? null : new Set([...inScope].map((n) => `PR #${n}`));
  const kept: Action[] = [];
  for (const action of plan.actions)
    if (
      scoped !== null &&
      /^PR #\d+$/.test(action.target) &&
      !scoped.has(action.target)
    )
      plan.withheld?.push(action.target);
    else if (targets.has(action.target)) {
      plan.held.push({
        target: action.target,
        stage: action.stage,
        reason:
          action.stage === "followup"
            ? `follow-up held: a person's hold label is still on this merged pull request and stands its follow-up down until a person releases the hold; without it the tick would followup: ${action.reason}`
            : `a person's hold label stands the dispatcher down from it; without it the tick would ${action.stage}: ${action.reason}`,
        ...(action.cause === undefined ? {} : { cause: action.cause }),
      });
      plan.withheld?.push(action.target);
    } else kept.push(action);
  plan.actions = kept;
}

/** What goes out where the listing read but a joined workspace cannot be vouched for: a notification as it is, a launch as its recovery need, else nothing. */
function unreportedAction(
  action: Action,
  held: { workspace?: string; reason: string },
  recover: Recover | undefined,
): Action | null {
  if (held.workspace === undefined) return null;
  if (action.stage === "notify") return action;
  return recover?.(held.workspace, held.reason) ?? null;
}

/** The need that stands in for a launch whose workspace the runtime cannot vouch for, from that workspace and the reason. */
type Recover = (workspace: string, reason: string) => Action;

type Want = (
  action: Action,
  joined: (w: Workspace) => boolean,
  recover?: Recover,
) => void;

/**
 * A drive's re-arm or takeover held back by a workspace whose terminals the
 * runtime cannot report: a person's need that says so, rather than a
 * pull request left off the line.
 */
function unreportedNeed(slug: string, pr: DrivenPr, wanted: Action): Recover {
  return (workspace, reason) => ({
    stage: "notify",
    target: wanted.target,
    record: wanted.record,
    reason: `${wanted.reason}; but ${reason}, so nothing is started until a person settles it`,
    evidence: wanted.evidence,
    cause: "needs-person",
    notice: unreportedNotice(slug, pr, wanted.reason, workspace, reason),
  });
}

/** The launch whose driver wrote the stop a drive's notification is about; `null` for a re-arm, or a stop no launch of this host's wrote. */
function notifiedStop(
  cause: NotifyCause | undefined,
  pr: DrivenPr,
  launches: ReadRecord[],
): ReadRecord | null {
  return cause === undefined ? null : stoppingLaunch(pr, launches);
}

/** A drive action's evidence: the pull request's, and what the stopping launch's closing report says. */
function driveEvidence(pr: DrivenPr, stop: ReadRecord | null): Evidence {
  return {
    url: pr.url,
    head: pr.head,
    ...pr.evidence,
    ...driveReportEvidence(stop, pr.waiting),
  };
}

/** A re-arm's ledger facts, or a notification's cause and message; `stop` is the launch whose driver wrote the notified stop (`drive-report-need.ts`). */
function stageFields(
  slug: string,
  pr: DrivenPr,
  cause: NotifyCause | undefined,
  stop: ReadRecord | null,
): Pick<Action, "facts" | "redrive" | "cause" | "notice" | "launched"> {
  if (cause === undefined)
    return {
      facts: factsOf(pr),
      ...(pr.stale === undefined ? {} : { redrive: pr.stale }),
    };
  return {
    cause,
    notice: cause === "parked" ? parkNotice(slug, pr) : stopNotice(slug, pr),
    ...(stop === null ? {} : { launched: true as const }),
  };
}

/** Another host's launch claim whose launch started the driver a takeover replaces. */
type TakeoverClaim = NonNullable<Action["takeoverClaim"]>;

/** The launch-record holds that leave a drive quiet, by the class the report gives it. */
const QUIET_HOLDS: ReadonlyMap<DriveHold["kind"], LedgerClass> = new Map([
  ["refused", "refused"],
  ["redriven", "stale"],
  ["armed", "unarmed"],
]);

/** Why a silent driver no launch started may be taken over: this host shows its run ended, or a person asked for the drive once its heartbeat had lapsed; `null` otherwise. */
function goneDriver(pr: DrivenPr): string | null {
  if (goneUnlaunched(pr))
    return `this host shows its run ended (${String(pr.evidence.driverCheck)})`;
  return pr.class === "silent" &&
    pr.evidence.rearm === true &&
    pr.evidence.settled !== true
    ? `${pr.why} (${String(pr.evidence.driverCheck)})`
    : null;
}

/** Why the plan wants a drive's action, in one sentence. */
function wantReason(
  pr: DrivenPr,
  takeover: string | null,
  claim: TakeoverClaim | null,
  holder: HolderReading | null,
  gone: string | null = null,
): string {
  if (gone !== null)
    return `drive ledger silent, no launch started its driver, and ${gone}: take it over (drive.ts --take-over decides)`;
  if (takeover !== null)
    return `drive ledger silent, and this machine's launch record ${takeover} started its driver: take it over (drive.ts --take-over decides)`;
  if (claim !== null)
    return `drive ledger silent, and host ${claim.host}'s launch claim (comment ${claim.id}, its launch record ${claim.record}) started its driver: take it over (drive.ts --take-over decides)`;
  if (holder !== null)
    return `drive ledger silent, no launch started its driver, and this clone's drive doctor reads its holder ${holder.verdict} (${holder.reason}): take it over (drive.ts --take-over decides)`;
  const source =
    pr.class !== "unarmed"
      ? "drive ledger"
      : typeof pr.evidence.adopted === "string"
        ? "adoption rule"
        : pr.evidence.pickupArm === true
          ? "pickup handoff"
          : typeof pr.evidence.assignedTo === "string"
            ? "pull request assignment"
            : "drive label";
  return `${source} ${pr.class}: ${pr.why}`;
}

/** The ledger classes a launch can start from, which another host's claims are read beside. */
const LAUNCHABLE: ReadonlySet<LedgerClass> = new Set([
  "silent",
  "stale",
  "re-armable",
  "unarmed",
  "stopped-unknown",
]);

/** The holds of another host's claims that leave a drive quiet, by the class the report gives it. */
const FOREIGN_QUIET: ReadonlyMap<ForeignHold["kind"], LedgerClass> = new Map([
  ["refused", "refused"],
  ["redriven", "stale"],
  ["armed", "unarmed"],
]);

/** The row of a drive whose launch claims did not read: a listing a failed call stopped carries that call's class, a claim that does not read none. */
function unreadClaims(
  target: string,
  why: string,
  claims: Outcome<SharedClaim[], "unreadable">,
): Unplaced {
  const failure = claims.ok ? undefined : readFailureOf(claims.failure);
  return {
    target,
    record: "forge",
    reason: why,
    readFailed: true,
    ...(failure === undefined ? {} : { failure }),
  };
}

/**
 * Another host's claims beside a drive this host's records leave open:
 * `true` when they placed it (held, quiet or unplaced), else the takeover of
 * a driver another host started, or `null`.
 */
function planForeign(
  input: PlanInput,
  pr: DrivenPr,
  plan: Plan,
  want: Want,
): true | TakeoverClaim | null {
  const shared = input.shared;
  if (
    shared === undefined ||
    !(LAUNCHABLE.has(pr.class) || pr.class === "needs-person")
  )
    return null;
  const target = `PR #${pr.number}`;
  const claims =
    shared.drives.get(pr.number) ??
    failed("unreadable", "they were not read this tick");
  const hold = foreignHold(pr, claims, shared.host);
  // A drive that waits on a person is only notified of: another host's open
  // claim holds that notification, and an unread one may hold it too; no other
  // claim reading applies.
  if (
    pr.class === "needs-person" &&
    hold.kind !== "held" &&
    hold.kind !== "unread"
  )
    return null;
  if (
    hold.kind === "none" ||
    (hold.kind === "refused" &&
      pr.class === "stopped-unknown" &&
      pr.evidence.noCause === true)
  )
    return null;
  if (hold.kind === "unread") {
    plan.unplaced.push(unreadClaims(target, hold.why, claims));
    return true;
  }
  const says = hold.claim.says.value;
  if (hold.kind === "takeover")
    return {
      id: hold.claim.id,
      host: String(says.host),
      record: String(says.record),
    };
  if (hold.kind === "held") {
    plan.running.push({
      target,
      stage: "rearm",
      reason: `held by host ${String(says.host)}: ${hold.why}`,
      evidence: { claim: hold.claim.id, host: says.host, record: says.record },
    });
    raiseStranded(
      strandedByClaim(input.slug, pr, hold.claim, input.nowMs),
      want,
    );
    return true;
  }
  plan.quiet.push({
    target,
    class: FOREIGN_QUIET.get(hold.kind) ?? pr.class,
    why: hold.why,
  });
  return true;
}

/**
 * Whether the drive keeps its tree as it reads: unread sessions, an open
 * workspace holding the tree, or an explicit rearm, whose request stays
 * while launch admission observes a missing original tree and starts the
 * bounded tree-blocker clock itself.
 */
function treeKept(
  pr: DrivenPr,
  sessions: SessionsReport,
  actor: string,
): boolean {
  return (
    typeof pr.evidence.rearmRequestId === "number" ||
    !sessions.ok ||
    workspaceOfTree(sessions.workspaces, actor) !== undefined
  );
}

/**
 * A stall re-drive bound to the tree that holds the work it left: `null`
 * where that tree is another host's, whose dispatcher re-drives it there; a
 * person's where it is this host's and no open workspace holds it, since a
 * fresh tree would not carry the work; else the drive as it reads. Unread
 * sessions leave it as it reads, for the plan's own report of them.
 */
function treeBound(pr: DrivenPr, sessions: SessionsReport): DrivenPr | null {
  const tree = pr.stale?.tree ?? requestedTree(pr);
  if (tree === undefined) return pr;
  if (!tree.here) return null;
  if (treeKept(pr, sessions, tree.actor)) return pr;
  const { stale: _bound, ...rest } = pr;
  return {
    ...rest,
    class: "needs-person",
    evidence:
      pr.evidence.rearm === true
        ? {
            ...pr.evidence,
            rearmFailedRequest: pr.evidence.rearmRequestId ?? null,
          }
        : pr.evidence,
    why: `${pr.stale?.cause ?? pr.why}, leaving work in its tree (${tree.actor}), which no open workspace on this host holds: a fresh tree would not carry the work, so a person recovers it${conflictNote(pr.evidence.mergeable)} (see the drive's handoff)`,
  };
}

/** A drive left unplaced; a ledger or comments that did not read are said to be a failed read. */
function unplacedDrive(target: string, pr: DrivenPr): Unplaced {
  return {
    target,
    record: "forge",
    reason: pr.why,
    ...(pr.readFailed === true ? { readFailed: true as const } : {}),
    ...(pr.readFailed === true && pr.failure !== undefined
      ? { failure: pr.failure }
      : {}),
  };
}

/**
 * The drive as this host plans it, or `null` once it is reported quiet
 * because nothing is launched for it yet: its work is in a tree on another
 * host, its re-drive, re-arm or takeover waits out a backoff, or it is an automation pull
 * request that needs no work.
 */
function plannable(
  input: PlanInput,
  read: DrivenPr,
  plan: Plan,
  want: Want,
): DrivenPr | null {
  const target = `PR #${read.number}`;
  const pr = treeBound(read, input.sessions);
  if (pr === null) {
    plan.quiet.push({
      target,
      class: read.class,
      why: `${read.why}; that tree is on another host, whose dispatcher re-drives it there${read.class === "silent" ? ", or a person takes the drive over from a clone of their own with drive.ts --take-over" : ""}`,
    });
    raiseStrandedDrive(input, read, want);
    return null;
  }
  const startsBlocked = automationStartBlock(pr);
  // A silent drive the opt-out blocks is not quiet: its person is still told
  // (planDrive), only the takeover is withheld.
  const waiting =
    backingOff(pr, input.nowMs) ??
    retryWaiting(pr, input.nowMs) ??
    (startsBlocked === null ||
    (pr.class === "silent" && pr.evidence.trustedDriveManual === true)
      ? null
      : `${pr.why}; ${startsBlocked}`);
  if (waiting === null) return pr;
  plan.quiet.push({ target, class: pr.class, why: waiting });
  // Nothing is launched for the drive, but a launch of unknown process still
  // holds its account's slot.
  raiseStrandedDrive(input, read, want);
  return null;
}

/** A stranded hold's need, placed beside the sessions the runtime reports as any notification is. */
function raiseStranded(stranded: StrandedHold | null, want: Want): void {
  if (stranded !== null) want(stranded.action, stranded.joined);
}

/** A drive's stranded hold, from the launch records this machine holds for it. */
function raiseStrandedDrive(input: PlanInput, pr: DrivenPr, want: Want): void {
  raiseStranded(
    strandedByRecord(input.slug, pr, input.launches, input.nowMs),
    want,
  );
}

/** Who takes a drive over, and what could not be read, where the opt-out (`blocked`) does not withhold the takeover. */
function takeoverReading(
  input: PlanInput,
  pr: DrivenPr,
  hold: DriveHold,
  blocked: string | null,
  claimed: TakeoverClaim | null,
) {
  const takeover =
    blocked === null && hold.kind === "takeover" ? hold.record.record.id : null;
  const foreign = takeover === null && blocked === null ? claimed : null;
  const read =
    blocked === null
      ? orphanReading(pr, input, takeover, foreign)
      : { holder: null, gone: null, unread: `${pr.why}; ${blocked}` };
  return { takeover, foreign, ...read };
}

/** One driven pull request: quiet, unplaced, held by a launch record or another host's claim, or wanted. */
/** The drive, unless its rearm request moved on to a later one. */
function unmoved(pr: DrivenPr | null): DrivenPr | null {
  return pr?.evidence.rearmMoved === true ? null : pr;
}

function planDrive(
  input: PlanInput,
  read: DrivenPr,
  plan: Plan,
  want: Want,
): void {
  const { slug, launches } = input;
  const target = `PR #${read.number}`;
  const pr = unmoved(plannable(input, read, plan, want));
  if (pr === null) return;
  const hold = driveHold(pr, launches);
  if (heldByRecord(target, pr, hold, plan)) {
    raiseStrandedDrive(input, pr, want);
    return;
  }
  const blocked = pr.class === "silent" ? automationStartBlock(pr) : null;
  // Another host's open takeover on these ledger facts holds the drive even
  // where this host's own record would take it over.
  // The opt-out withholds only the takeover: the other host's claim is still
  // placed, and its diagnostics raised.
  const claimed = planForeign(input, pr, plan, want);
  if (claimed === true) return;
  const { takeover, foreign, holder, gone, unread } = takeoverReading(
    input,
    pr,
    hold,
    blocked,
    claimed,
  );
  const taken =
    takeover !== null || foreign !== null || holder !== null || gone !== null;
  if (QUIET.has(pr.class) && !taken) {
    plan.quiet.push({ target, class: pr.class, why: pr.why });
    return;
  }
  if (pr.class === "unplaced") {
    plan.unplaced.push(unplacedDrive(target, pr));
    return;
  }
  const cause = taken ? undefined : NOTIFY.get(pr.class);
  const staged = unread === null ? pr : { ...pr, why: unread };
  const stop = notifiedStop(cause, staged, launches);
  const action: Action = {
    stage: cause === undefined ? "rearm" : "notify",
    target,
    record: "forge",
    reason: unread ?? wantReason(pr, takeover, foreign, holder, gone),
    evidence: driveEvidence(pr, stop),
    ...stageFields(slug, staged, cause, stop),
    ...takeoverFields(takeover, foreign, holder, gone),
  };
  want(
    action,
    (w) => w.prs.includes(pr.number),
    unreportedNeed(slug, pr, action),
  );
}

/** Whether a launch record placed a drive; a ledger that did not read is still said so, as the record does not decide that. */
function heldByRecord(
  target: string,
  pr: DrivenPr,
  hold: DriveHold,
  plan: Plan,
): boolean {
  const stoppedWithoutCause =
    hold.kind === "refused" &&
    pr.class === "stopped-unknown" &&
    pr.evidence.noCause === true;
  if (stoppedWithoutCause || !placedByHold(target, hold, plan)) return false;
  if (pr.class === "unplaced" && pr.readFailed === true)
    plan.unplaced.push(unplacedDrive(target, pr));
  return true;
}

/**
 * A silent driver no launch started is taken over once this clone's doctor
 * reads its holder dead or wedged; otherwise a person is notified with the
 * doctor's reading.
 */
function orphanReading(
  pr: DrivenPr,
  input: PlanInput,
  takeover: string | null,
  foreign: TakeoverClaim | null,
): {
  holder: HolderReading | null;
  gone: string | null;
  unread: string | null;
} {
  if (takeover !== null || foreign !== null)
    return { holder: null, gone: null, unread: null };
  const gone = goneDriver(pr);
  if (pr.class !== "silent" || gone !== null)
    return { holder: null, gone, unread: null };
  if (pr.evidence.settled === true)
    return { holder: null, gone: null, unread: pr.why };
  const orphan = orphanTakeover(pr, input.holders);
  return "why" in orphan
    ? { holder: null, gone: null, unread: orphan.why }
    : { holder: orphan.holder, gone: null, unread: null };
}

/** Whether this machine's launch records placed a drive: held by a record, or quiet behind one. */
function placedByHold(target: string, hold: DriveHold, plan: Plan): boolean {
  if (hold.kind === "held") {
    plan.running.push({
      target,
      stage: "rearm",
      reason: hold.why,
      evidence: { record: hold.record.record.id },
    });
    return true;
  }
  const quiet =
    hold.kind === "limited" ? hold.class : QUIET_HOLDS.get(hold.kind);
  if (quiet === undefined || !("why" in hold)) return false;
  plan.quiet.push({ target, class: quiet, why: hold.why });
  return true;
}

/** A takeover's fields: the launch record whose driver it replaces, the claim of another host's that started it, or the holder the doctor read. */
function takeoverFields(
  takeover: string | null,
  claim: TakeoverClaim | null,
  holder: HolderReading | null,
  gone: string | null,
): Pick<
  Action,
  "takeover" | "takeoverClaim" | "takeoverHolder" | "takeoverGone"
> {
  if (takeover !== null) return { takeover };
  if (claim !== null) return { takeoverClaim: claim };
  if (gone !== null) return { takeoverGone: gone };
  return holder === null ? {} : { takeoverHolder: holder };
}
