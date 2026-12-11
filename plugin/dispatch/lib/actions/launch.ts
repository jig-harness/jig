/** Account admission, launch records and outcomes shared by the apply stages. */
import type { HostTurn } from "../apply-order.ts";
import { formatWallBlock } from "../account-reserve.ts";
import type { SignInChecks } from "./account-sign-in.ts";
import { identityOf } from "./account-identity.ts";
import { allowListOf } from "./provider-check.ts";
import type { AllowList } from "../provider-allow.ts";
import { stampProvider } from "../provider-launch.ts";
import { withheldNames } from "../credential-env.ts";
import { giveBackLaunch, reserveLaunch } from "../provider-spend.ts";
import { accountLaunchOrdinal } from "../account-ordinal.ts";
import {
  type CodexOptIn,
  notAdmitted,
  refreshWalls,
  replaySlotBlock,
  holdingRecords,
  sharesSlot as takeoverShares,
  type Slots,
  slotsOf,
} from "../accounts.ts";
import {
  unrecordedDriverMatches,
  takeoverHostDriver,
} from "../host-drivers.ts";
import { servesLaunch } from "../account-tiers.ts";
import {
  admission,
  type AccountAdmission,
  keepsTakeoverAccount,
  waitsForRearmSlot,
} from "./admission.ts";
import type { HostDrivers } from "../host-drivers.ts";
import {
  isInteractive,
  type LaunchAttempt,
  type LaunchRecord,
  type ReadRecord,
  removeRecord,
  removeRecordIf,
  writeRecord,
} from "../launches.ts";
import type { MachineConfig } from "../machine-config.ts";
import {
  dispatchedMark,
  type ItemTarget,
  type LaunchStage,
  type NoticesTarget,
  type PullRequestTarget,
  type RuntimeReceipt,
  type SessionRuntime,
  tabTitle,
} from "../runtime/port.ts";
import { holderRefusal } from "../holder-notices.ts";
import { PICKUP_SKILL } from "../session.ts";
import { retryable } from "../stuck-launches.ts";
import { personPickupBlock } from "../person-pickup-holds.ts";
import { failureText } from "../text.ts";
import { Defect } from "../../../shared/outcome.ts";
import type {
  Action,
  LaneWait,
  BusyHolder,
  DetachedCheckout,
  LaunchOutcome,
  RepoTarget,
  Stage,
} from "../types.ts";
import type { SessionsReport } from "../runtime/port.ts";
import { detachedField } from "../runtime/port.ts";
import { leftBehind } from "./followup-lane.ts";
import { openRoomWait, takeOpen } from "./open-budget.ts";
import { type Admitting, type ActYield, slowly } from "../act-yield.ts";
import type { Reservation } from "../act-reservations.ts";
import type { LoadKind } from "../dashboard-contract.ts";
import { judge, type LoadState, VALIDATION_GAUGES } from "../load.ts";
import { currentIso, currentMs } from "../../../shared/time.ts";
import { enforcedDeadlineMs, settleMs, timeLeftMs } from "./launch-deadline.ts";
import {
  checksStage,
  heldAccounts,
  heldDetail,
  type Preflight,
} from "../preflight.ts";

export { enforcedDeadlineMs, settleMs, timeLeftMs } from "./launch-deadline.ts";
export { rotated } from "./launch-rotation.ts";

/** What `--apply` carries across a tick's repositories. */
export interface ApplyState {
  machine: MachineConfig;
  /** Under the host's `priorities.enforce`, the pickups' places in the host's order and where a launch waits for its earlier starts in other repositories (`apply-order.ts`). */
  hostTurn?: HostTurn;
  runtime: SessionRuntime;
  /** Every launch record, the ones this tick writes appended. */
  records: ReadRecord[];
  table: Slots[];
  /** The account of the most recent launch record, where the turn resumes. */
  last: string | null;
  /** Equal-weight cursors saved by launch-history pruning, read once as the tick starts. */
  rotationCursors?: import("../account-cursor.ts").RotationCursors;
  /** The tick's pass deadline in seconds (0 for none), recorded for the driver and follow-up wrapper. */
  passDeadlineSec: number;
  /** The tick's Codex bypass opt-in, also recorded so the pass uses the admitted options. */
  codexOptIn: CodexOptIn;
  /** Live driver locks read at the start of this apply phase. */
  drivers?: HostDrivers;
  /** Each repository's sessions as its observation read them, by slug, for judging another repository's stuck records (`followup-lane.ts`). */
  sessionsOf?: Map<string, SessionsReport>;
  /** The workspaces this tick has opened so far, within `opens_per_tick`. */
  opened?: number;
  /** Opens spent on notices, which do not consume the launches' allowance. */
  noticesOpened?: number;
  /** The notification channels this tick has reported unreachable, so a host's fault is reported once a tick, not once a repository. */
  channelFaults?: Set<string>;
  /** The notification channels this tick started from the causes that already stood, by name, so the receipt tells it once however many repositories start them (`notify.ts`). */
  channelStarts?: Map<string, { channel: string; causes: number }>;
  /** The follow-up workspaces this tick has opened so far, within `followup_opens_per_tick`, outside `opened` (`followup-lane.ts`). */
  followupOpened?: number;
  /** When the tick began (its invocation, not its act phase), for its overall deadline. */
  startedAt?: number;
  /** The index of this tick among the applying ticks, which rotates the order of everything that shares the allowance. */
  tick?: number;
  /** How many repositories the tick walks, the radix the stages' and targets' turns count in. */
  repos?: number;
  root?: string;
  weights?: import("../local-weights.ts").AccountWeights | undefined;
  /** The host's gauges as this tick read them under the act lock, and what its launches have reserved of them (`load.ts`). */
  load?: LoadState;
  /** The checks run on an account before a tracker stage launches on it, and their answers this tick (`preflight.ts`). */
  preflight?: Preflight;
  signInChecks?: SignInChecks;
  /** Each repository's `dispatch.allowed_providers` as this tick read it, by slug; `null`, or a slug it lacks, for none (`provider-allow.ts`). */
  allowedProviders?: Map<string, string[] | null>;
  /** How the tick gives up its act lock around a slow runtime call (`act-yield.ts`); absent: every call runs under it. */
  actYield?: ActYield;
  /** The launch admitted on an account whose record is not yet written, which a reservation holds while its workspace opens. */
  admitting?: Admitting;
  /** Other ticks' reservations this tick counts, by id. */
  foreign?: Map<string, Reservation>;
  /** Why this tick admits no further launch: what it read again outside the act lock does not let a slot be told free. */
  halted?: string;
}

/** The runtime calls one launch makes after its timeout: the mark, the terminal, the run tab and the agent read-back. */
const LAUNCH_CALLS = 4;

/** The runtime-timeout calls a launch needs before it: the repository lookup and the identity check after the open, beside its admission's identity checks. The open itself runs on the workspace timeout. */
const PREPARATION_CALLS = 2;

/** The identity checks admission may make: one per account, since each failed check moves on to the next. */
function admissionChecks(state: Pick<ApplyState, "machine">): number {
  return Math.max(1, state.machine.accounts.length);
}

/** What the tick has left for reads that still leaves a runtime launch its preparation and its room; `null` for a tick that keeps no start. `checksAhead`: the identity checks admission may still make, 0 for a read of an admitted launch. */
export function readRoomMs(
  state: Pick<ApplyState, "startedAt" | "machine">,
  checksAhead = admissionChecks(state),
): number | null {
  const left = timeLeftMs(state);
  return left === null
    ? null
    : left -
        settleMs(
          state.machine.runtimeTimeoutMs,
          checksAhead + PREPARATION_CALLS + LAUNCH_CALLS,
        ) -
        settleMs(state.machine.workspaceTimeoutMs);
}

/**
 * Why the tick cannot settle a runtime launch now; `null` when it can. The
 * launch is admitted on its settlement bound, not its timeout, and the
 * receipt's reserve is already out of the time left.
 */
export function launchRoom(state: ApplyState): string | null {
  const left = timeLeftMs(state);
  return left !== null &&
    left < settleMs(state.machine.runtimeTimeoutMs, LAUNCH_CALLS)
    ? "the tick deadline has no room for the launch and its receipt; a later tick retries this one"
    : null;
}

/**
 * Why the tick has no time left to start another launch: the runtime calls
 * of a tick are not bounded by a count, so the deadline its launcher enforces
 * is also checked, less the time its receipt needs. The deadline covers the
 * tick's planning as well, so it is the launcher's, not the smaller budget of
 * its launches. `null` while time remains.
 */
export function outOfTime(state: ApplyState): string | null {
  const left = timeLeftMs(state);
  if (left === null || left > 0) return null;
  const allowed =
    enforcedDeadlineMs(state.machine) - state.machine.runtimeTimeoutMs;
  return `this tick has used the ${Math.ceil(allowed / 1000)}s its timer allows; a later tick starts this one`;
}

type OpenedWorkspace = Pick<RuntimeReceipt, "cleanupFailure" | "detached"> & {
  workspace: NonNullable<LaunchRecord["workspace"]>;
};

export type Opened =
  | OpenedWorkspace
  | { waits: string; waitsOn?: LaneWait }
  | {
      refused: string;
      /** A proof established that the checkout is structurally the wrong one. */
      structural?: boolean;
      holder?: BusyHolder;
      detached?: DetachedCheckout;
    };

/**
 * Open a workspace through the runtime, within the tick's budget: a tick opens
 * at most `opens_per_tick`, one of them kept when Orca writes a notices card, and a
 * launch that needs another waits for the next tick rather than run past the
 * deadline the timer gives it. A follow-up's open (`lane`) is counted against
 * `followup_opens_per_tick` instead, never against the launches' or notices'.
 */
export async function openWithinBudget(
  state: ApplyState,
  repo: RepoTarget,
  target: ItemTarget | PullRequestTarget | NoticesTarget,
  lane = false,
  reserveNotice = true,
): Promise<Opened> {
  const notice = reserveNotice && "notices" in target;
  // The launch admitted for this open, the steward's included; an open that does not run gives it up, and a notices card has none.
  const admitting = notice ? undefined : state.admitting;
  delete state.admitting;
  const late = outOfTime(state) ?? openRoomWait(state);
  if (late !== null)
    return {
      waits: late,
      ...(lane ? { waitsOn: "tick-deadline" as const } : {}),
    };
  const spent = takeOpen(state, notice, lane);
  if (spent !== null) return spent;
  const opened = await openOutside(state, repo, target, admitting);
  if ("thrown" in opened) return { refused: opened.thrown };
  if (opened.ok && opened.workspace !== undefined)
    return {
      workspace: opened.workspace,
      ...(opened.cleanupFailure === undefined
        ? {}
        : { cleanupFailure: opened.cleanupFailure }),
      ...detachedField(opened.detached),
    };
  return {
    refused: `the workspace could not be opened${opened.lost ? " in time" : ""}: ${opened.detail}`,
    ...(opened.busyHolder === undefined ? {} : { holder: opened.busyHolder }),
    ...detachedField(opened.detached),
  };
}

/** The runtime's open, outside the act lock with the admitted launch's slot reserved; a throw is a refusal, a lost act lock a defect. */
async function openOutside(
  state: ApplyState,
  repo: RepoTarget,
  target: ItemTarget | PullRequestTarget | NoticesTarget,
  admitting: ApplyState["admitting"],
): Promise<RuntimeReceipt | { thrown: string }> {
  try {
    return await slowly(state, { slug: repo.slug, admitting }, () =>
      state.runtime.openWorkspace(repo, target),
    );
  } catch (error) {
    if (error instanceof Defect) throw error;
    return {
      thrown: `the workspace could not be opened: ${failureText(error)}`,
    };
  }
}

function attemptOf(receipt: RuntimeReceipt): LaunchAttempt {
  return {
    at: currentIso(),
    outcome: receipt.ok ? "sent" : receipt.lost ? "lost" : "failed",
    detail: receipt.detail,
  };
}
/** What the dispatcher's names call a record's target: the item's key, else `#<pr>`. */
function nameKey(
  record: Pick<LaunchRecord, "item" | "pr"> &
    Partial<Pick<LaunchRecord, "action">>,
): string {
  if (record.action === "steward") return "line";
  return record.item ?? `#${String(record.pr)}`;
}
/** The mark a record carries: the one it was written with, else the convention's for it. */
function markOf(record: LaunchRecord): string {
  return (
    record.mark ?? dispatchedMark(record.action, nameKey(record), record.id)
  );
}
/** What the runtime starts for a record: a headless pass (a drive's, a follow-up's, a pickup's), or an interactive pickup an earlier release recorded, which a runtime that cannot bind one refuses. */
function stageOf(record: LaunchRecord): LaunchStage {
  const named = {
    title: tabTitle(record.action, nameKey(record)),
    mark: markOf(record),
  };
  if (isInteractive(record))
    return {
      kind: "interactive",
      ...named,
      record: record.id,
      skill: PICKUP_SKILL,
      target: record.item as string,
      model: record.model,
      effort: record.effort,
    };
  return { kind: "headless", ...named, record: record.id };
}
/** Call the runtime's `launch` under the record's token, and keep its answer (and agent id) on the record. */
async function callLaunch(
  state: ApplyState,
  record: LaunchRecord,
): Promise<LaunchAttempt> {
  const workspace = record.workspace as { id: string; path: string };
  // A record an older plugin wrote has no mark; the launch marks its workspace, so the record keeps the same one.
  record.mark = markOf(record);
  // A tick that lost the act lock writes no record and calls nothing.
  state.actYield?.check();
  record.launchCalled = true;
  // Persist before the runtime is called: a tick that dies awaiting its answer must still find what this launch acts on (a replay's change history included).
  writeRecord(record, state.root);
  let receipt: RuntimeReceipt;
  try {
    receipt = await slowly(state, { slug: record.repo }, () =>
      state.runtime.launch(
        workspace,
        stageOf(record),
        record.account,
        record.token,
        record.sessionId ?? undefined,
      ),
    );
  } catch (error) {
    if (error instanceof Defect) throw error;
    receipt = { ok: false, lost: true, detail: failureText(error) };
  }
  const attempt = attemptOf(receipt);
  record.attempts.push(attempt);
  if (receipt.agentId !== undefined) record.agentId = receipt.agentId;
  writeRecord(record, state.root);
  return attempt;
}
/** Whether a takeover shares the slot of the record or live host driver it replaces on the same account. */
function sharesSlot(state: ApplyState, record: LaunchRecord): boolean {
  if (
    record.replaces !== null &&
    takeoverShares(
      state.table.map((s) => s.account),
      holdingRecords(state.records),
      record,
    )
  )
    return true;
  return state.drivers?.ok === true && record.replacesHostDriver !== undefined
    ? unrecordedDriverMatches(
        state.table.map((s) => s.account),
        state.records,
        state.drivers.value,
        slotsOf(state.table, record)?.account.name,
        record.replacesHostDriver,
      )
    : false;
}

/** A lost earlier answer might have started the wrapper, so only known failures release it. */
function releasable(record: LaunchRecord): boolean {
  return record.attempts.slice(0, -1).every((a) => a.outcome === "failed");
}

/** Release the slot of a record the runtime answered it started nothing for. */
function release(state: ApplyState, record: LaunchRecord): void {
  removeRecord(record.id, state.root);
  giveBackLaunch(record);
  state.records = state.records.filter((r) => r.record.id !== record.id);
  const slots = slotsOf(state.table, record);
  if (slots !== undefined && !sharesSlot(state, record)) slots.held -= 1;
}

/** What a record acts on, as a launch's outcome names it. */
function targetOfRecord(record: LaunchRecord): string {
  if (record.action === "steward") return "the steward";
  return record.item ?? `PR #${record.pr}`;
}

function outcome(
  record: LaunchRecord,
  attempt: LaunchAttempt,
  retried: boolean,
): LaunchOutcome {
  return {
    target: targetOfRecord(record),
    action: record.action,
    outcome:
      attempt.outcome === "sent"
        ? retried
          ? "retried"
          : "launched"
        : attempt.outcome,
    account: record.account,
    record: record.id,
    detail: attempt.detail,
  };
}

/** The launch an action asks for. */
function kindOf(action: Action): LaunchOutcome["action"] {
  if (action.stage === "steward") return "steward";
  if (action.stage === "pickup" || action.stage === "followup")
    return action.stage;
  return isTakeover(action) ? "takeover" : "rearm";
}

/** Whether a drive's action takes over a driver: one this host's record started, one another host's claim did, or one no launch started whose run this host shows ended or whose holder this clone's doctor reads dead or wedged. */
export function isTakeover(action: Action): boolean {
  return (
    action.takeover !== undefined ||
    action.takeoverClaim !== undefined ||
    action.takeoverHolder !== undefined ||
    action.takeoverGone !== undefined
  );
}

export function waits(
  action: Action,
  detail: string,
  account: string | null = null,
  waitsOn?: LaneWait,
): LaunchOutcome {
  return {
    target: action.target,
    action: kindOf(action),
    outcome: "waits",
    account,
    record: null,
    detail,
    ...(action.stage === "followup" ? { waitsOn: waitsOn ?? "admission" } : {}),
  };
}

function refused(
  action: Action,
  detail: string,
  account: string | null,
): LaunchOutcome {
  return { ...waits(action, detail, account), outcome: "refused" };
}

/** The workspace a launch runs in, or the outcome that ends it: a budget that waits, an open that failed. */
function workspaceOr(
  action: Action,
  opened: Opened,
  account: string,
): OpenedWorkspace | { outcome: LaunchOutcome } {
  if ("waits" in opened)
    return {
      outcome: {
        ...waits(action, opened.waits, account),
        ...(opened.waitsOn === undefined ? {} : { waitsOn: opened.waitsOn }),
      },
    };
  if ("refused" in opened) {
    const { refused: why, holder, detached } = opened;
    const base =
      holder === undefined
        ? refused(action, why, account)
        : { ...refused(action, holderRefusal(holder), account), holder };
    return { outcome: leftBehind(base, detached) };
  }
  return opened;
}

/**
 * The workspace a launch runs in once `opening` settles, with the admitted
 * account checked again after it, since an open can outlast the account's
 * wall or login; or the outcome that ends the launch.
 */
export async function openedFor(
  state: ApplyState,
  action: Action,
  slots: Slots,
  opening: Promise<Opened>,
): Promise<OpenedWorkspace | { outcome: LaunchOutcome }> {
  const opened = workspaceOr(action, await opening, slots.account.name);
  if ("outcome" in opened) return opened;
  const stale = await changedWhileOpening(state, action, slots);
  if (stale === null) return opened;
  return { outcome: leftBehind(stale, opened.detached) };
}

/** The pending records of `repo` whose launch got no answer and may be replayed once, of the actions `kinds` names. */
export function replayable(
  state: ApplyState,
  repo: string,
  kinds: ReadonlyArray<LaunchRecord["action"]>,
): LaunchRecord[] {
  return state.records
    .filter(
      ({ record, state: s }) =>
        record.repo === repo &&
        s.kind === "pending" &&
        kinds.includes(record.action) &&
        retryable(record),
    )
    .map((r) => r.record);
}

/** A replay blocker names the queue lane that explains why it cannot run. */
export type ReplayBlock = { detail: string; waitsOn: LaneWait };

/** Replay a pending record, preserving its key even when blocked. */
export async function replay(
  state: ApplyState,
  record: LaunchRecord,
  action: Action,
  blocked: string | ReplayBlock | null,
): Promise<LaunchOutcome> {
  blocked ??= personPickupBlock(record, state.root);
  const detail = typeof blocked === "string" ? blocked : blocked?.detail;
  const waitsOn =
    detail === undefined
      ? "tick-deadline"
      : typeof blocked === "string"
        ? undefined
        : blocked?.waitsOn;
  const late = detail ?? outOfTime(state) ?? launchRoom(state);
  if (late !== null)
    return {
      ...waits(
        action,
        `the pending launch of ${record.id} is not replayed: ${late}`,
        record.account,
        waitsOn,
      ),
      record: record.id,
    };
  const attempt = await callLaunch(state, record);
  if (attempt.outcome === "failed" && releasable(record))
    release(state, record);
  return outcome(record, attempt, true);
}

/** Why the account a pending record names cannot take its replayed launch now; `null` when it can. */
export async function accountBlock(
  state: ApplyState,
  record: LaunchRecord,
): Promise<ReplayBlock | null> {
  const blocked = (detail: string, waitsOn: LaneWait = "accounts") => ({
    detail,
    waitsOn,
  });
  const runtime = state.runtime.name === "process" ? "process" : "orca";
  const recordedRuntime = record.runtime ?? "orca";
  if (runtime !== recordedRuntime)
    return blocked(
      `the launch was reserved on the ${recordedRuntime} runtime and the machine now uses ${runtime}`,
      "admission",
    );
  if (state.halted !== undefined) return blocked(state.halted, "admission");
  refreshWalls(
    state.table,
    state.records,
    currentMs(),
    state.root,
    state.machine.wallBackoffMs,
  );
  const slots = slotsOf(state.table, record);
  if (slots === undefined)
    return blocked(`${record.account} is no longer in the machine file`);
  const unavailable = replaySlotBlock(
    slots,
    record,
    state.codexOptIn,
    allowListOf(state, record.repo),
  );
  if (unavailable !== null) return blocked(unavailable);
  const identity = await identityOf(state, slots);
  if ("waits" in identity) return blocked(identity.waits, identity.waitsOn);
  if (!identity.ok)
    return blocked(`identity check: ${identity.reason}`, "admission");
  const preflight = state.preflight;
  if (preflight === undefined || !checksStage(preflight, record.action))
    return null;
  const late = noPreflightRoom(state);
  if (late !== null) return blocked(late, "tick-deadline");
  const held = await heldAccounts(
    preflight,
    record.repo,
    record.action as Stage,
    [slots.account],
    Math.ceil(state.machine.runtimeTimeoutMs / 1000),
  );
  return held.size === 0 ? null : blocked(heldDetail(held));
}

/** Why the tick has no time left for a preflight probe and its receipt; `null` when it has. */
function noPreflightRoom(state: ApplyState): string | null {
  const left = timeLeftMs(state);
  return left !== null && left < settleMs(state.machine.runtimeTimeoutMs)
    ? "the tick deadline has no room for the issue preflight and its receipt; a later tick retries this one"
    : null;
}

/**
 * The accounts the preflight holds a launch of `action` back on, of those
 * it could be admitted on under its deadline (a pickup's or a steward's
 * `pickupDeadlineSec`, else the pass deadline), each with its answer; or
 * the outcome of a launch the tick has no time left to ask for.
 */
async function preflightHolds(
  state: ApplyState,
  repo: string,
  action: Action,
  pickupDeadlineSec: number,
): Promise<
  { held: Map<string, string>; waitsOn?: LaneWait } | { outcome: LaunchOutcome }
> {
  const preflight = state.preflight;
  if (preflight === undefined || !checksStage(preflight, action.stage))
    return { held: new Map() };
  const late = noPreflightRoom(state);
  if (late !== null)
    return { outcome: waits(action, late, null, "tick-deadline") };
  const deadlineSec =
    action.stage === "pickup" || action.stage === "steward"
      ? pickupDeadlineSec
      : state.passDeadlineSec;
  const accounts = state.table.map((s) => s.account);
  const never = new Set(
    notAdmitted(accounts, deadlineSec, state.codexOptIn).map((n) => n.account),
  );
  let deferred = false;
  const held = await heldAccounts(
    preflight,
    repo,
    action.stage,
    accounts.filter(
      (a) =>
        !never.has(a.name) &&
        servesLaunch(a, action.stage, action.tier) &&
        state.table.some(
          (s) => s.account.name === a.name && (s.weight.configured ?? 0) > 0,
        ),
    ),
    Math.ceil(state.machine.runtimeTimeoutMs / 1000),
    () => {
      const late = noPreflightRoom(state);
      if (late !== null) deferred = true;
      return late;
    },
  );
  return { held, ...(deferred ? { waitsOn: "tick-deadline" as const } : {}) };
}

/** The kind of launch whose reservation an action counts. */
export function loadKindOf(action: Action): LoadKind {
  if (action.stage === "steward") return "steward";
  if (action.stage === "pickup" || action.stage === "followup")
    return action.stage;
  return "drive";
}

/** The admitted account, unless the host's load holds the launch. */
function byLoad(
  state: ApplyState,
  repo: string,
  action: Action,
  slots: Slots,
  pickupDeadlineSec: number,
): AccountAdmission {
  if (state.load === undefined) return { slots };
  const held = judge(
    state.load,
    loadKindOf(action),
    repo,
    action.target,
    pickupDeadlineSec * 1000,
    action.relaunch?.lockWait === true ? VALIDATION_GAUGES : [],
    action.relaunch?.lockWait === true,
  );
  return held === null
    ? { slots }
    : { outcome: waits(action, held, slots.account.name), capacity: "load" };
}

/** Whether a refused identity ends admission: a takeover tied to the slot of the driver it takes over. */
function keepsTakeover(
  state: ApplyState,
  action: Action,
  name: string,
  clone: string | null,
  excluded: ReadonlySet<string>,
  allowed: AllowList | undefined,
): boolean {
  const holder = takeoverHostDriver(
    action.takeoverHolder,
    state.drivers,
    state.table.map((entry) => entry.account),
    state.records,
    clone,
    Number(action.target.replace("PR #", "")),
  );
  return keepsTakeoverAccount(
    state,
    action,
    holder?.account,
    name,
    excluded,
    allowed,
  );
}

/** The admission that waits on the accounts: the refusal an identity check left, else what the slots say. */
function accountsWait(
  state: ApplyState,
  action: Action,
  failed: ReadonlySet<string>,
  held: ReadonlyMap<string, string>,
  waitsOn: LaneWait | undefined,
  refusal: LaunchOutcome | null,
  why: string,
  allowed?: AllowList,
): AccountAdmission {
  return {
    ...(refusal === null && waitsForRearmSlot(state, action, failed, allowed)
      ? { capacity: "accounts" as const }
      : {}),
    outcome: refusal ?? {
      ...waits(action, withHeld(state, held, why)),
      // A follow-up says what it waits on: here, the accounts.
      ...(action.stage === "followup"
        ? { waitsOn: waitsOn ?? "accounts" }
        : {}),
    },
  };
}

/**
 * Check account identity and load after admission. A failed identity can pass
 * to the next account, except for a takeover tied to its recorded slot.
 */
export async function admitAccount(
  state: ApplyState,
  repo: string,
  action: Action,
  pickupDeadlineSec = 0,
  clone: string | null = null,
): Promise<AccountAdmission> {
  delete state.admitting;
  if (state.halted !== undefined)
    return { outcome: waits(action, state.halted) };
  refreshWalls(
    state.table,
    state.records,
    currentMs(),
    state.root,
    state.machine.wallBackoffMs,
  );
  const checked = await preflightHolds(state, repo, action, pickupDeadlineSec);
  if ("outcome" in checked) return checked;
  const { held } = checked;
  // An account the preflight holds is passed over, as one that fails its identity check is.
  const failed = new Set<string>(held.keys());
  let refusal: LaunchOutcome | null = null;
  for (;;) {
    const admitted = admission(
      state,
      action,
      failed,
      pickupDeadlineSec,
      clone,
      allowListOf(state, repo),
    );
    if ("waits" in admitted)
      return accountsWait(
        state,
        action,
        failed,
        held,
        checked.waitsOn,
        refusal,
        admitted.waits,
        allowListOf(state, repo),
      );
    const slots = admitted.admitted;
    const identity = await identityOf(state, slots);
    if ("waits" in identity)
      return {
        outcome: waits(
          action,
          identity.waits,
          slots.account.name,
          identity.waitsOn,
        ),
      };
    if (identity.ok) {
      const kind = loadKindOf(action);
      const at = {
        account: slots.account.name,
        kind,
        repo,
        target: action.target,
      };
      const admitted = byLoad(state, repo, action, slots, pickupDeadlineSec);
      if (!("outcome" in admitted)) state.admitting = at;
      return admitted;
    }
    const name = slots.account.name;
    refusal ??= refused(action, `identity check: ${identity.reason}`, name);
    if (keepsTakeover(state, action, name, clone, failed, allowListOf(state, repo)))
      return { outcome: refusal };
    failed.add(name);
  }
}

/** Why a launch waits on the accounts, the preflight's holds first: the slots alone would describe an account it held as free. */
function withHeld(
  state: ApplyState,
  held: ReadonlyMap<string, string>,
  why: string,
): string {
  if (held.size === 0) return why;
  return state.table.every((s) => held.has(s.account.name))
    ? heldDetail(held)
    : `${heldDetail(held)}; otherwise ${why}`;
}

/** Opening a workspace can outlast the wall or the login the account was admitted under, and the read after it can halt the tick's launches. */
async function changedWhileOpening(
  state: ApplyState,
  action: Action,
  slots: Slots,
): Promise<LaunchOutcome | null> {
  const name = slots.account.name;
  if (state.halted !== undefined) return waits(action, state.halted, name);
  refreshWalls(
    state.table,
    state.records,
    currentMs(),
    state.root,
    state.machine.wallBackoffMs,
  );
  if (slots.wallUnrecorded)
    return waits(
      action,
      `${name} ended on a wall that was not recorded while the workspace opened`,
      name,
      "accounts",
    );
  if (slots.wall !== null)
    return waits(
      action,
      `${name} was ${formatWallBlock(slots.wall)} while the workspace opened`,
      name,
      "accounts",
    );
  const after = await identityOf(state, slots);
  if ("waits" in after) return waits(action, after.waits, name, after.waitsOn);
  // The launch that follows is a runtime call of its own.
  const late = after.ok ? launchRoom(state) : null;
  if (late !== null) return waits(action, late, name, "tick-deadline");
  return after.ok
    ? null
    : refused(
        action,
        `identity check after the workspace opened: ${after.reason}`,
        name,
      );
}

/**
 * Write the record and hold its slot, before anything that acts for it:
 * from here on the record holds its stage and its account's slot. Returns
 * false, with nothing written or held, when a capped account's reservation
 * was not kept: the launch is refused rather than run unreserved.
 */
export function holdRecord(
  state: ApplyState,
  record: LaunchRecord,
  slots: Slots,
): boolean {
  record.accountLaunchOrdinal = accountLaunchOrdinal(state.records, record) + 1;
  stampProvider(record, slots.account);
  record.credentialEnv = [...withheldNames(state.machine)];
  delete state.admitting;
  if (!reserveLaunch(slots, record, currentMs())) return false;
  if (state.runtime.name === "process") record.runtime = "process";
  else delete record.runtime;
  writeRecord(record, state.root);
  if (!sharesSlot(state, record)) slots.held += 1;
  state.records.push({ record, state: { kind: "pending" }, result: null });
  state.last = slots.account.name;
  return true;
}

/** Why a launch is refused when its provider reservation could not be kept. */
export const RESERVATION_NOT_KEPT =
  "the provider spend reservation could not be recorded, so the launch is not started";

/** Give back the slot and remove the record of a held launch that is not going ahead. */
export function dropRecord(state: ApplyState, record: LaunchRecord): void {
  release(state, record);
}

/**
 * Give a pending record back only while its row still reads as pending: a
 * wrapper that claimed it, or an exit written, since leaves it in place.
 * Returns whether it was given back.
 */
export function dropPendingRecord(
  state: ApplyState,
  record: LaunchRecord,
): boolean {
  if (!removeRecordIf(record.id, { claim: null, exit: null }, state.root, true))
    return false;
  giveBackLaunch(record);
  state.records = state.records.filter((r) => r.record.id !== record.id);
  const slots = slotsOf(state.table, record);
  if (slots !== undefined && !sharesSlot(state, record)) slots.held -= 1;
  return true;
}

/** Call `launch` under a held record's token; a launch the runtime answered it did not start gives the slot back. */
export async function launchHeld(
  state: ApplyState,
  record: LaunchRecord,
): Promise<LaunchOutcome> {
  // The claim and every wait before this point may have spent the time admitted for the launch.
  const late = personPickupBlock(record, state.root) ?? launchRoom(state);
  if (late !== null) {
    release(state, record);
    return {
      target: targetOfRecord(record),
      action: record.action,
      outcome: "waits",
      account: record.account,
      record: null,
      detail: late,
      ...(record.action === "followup"
        ? { waitsOn: "tick-deadline" as const }
        : {}),
    };
  }
  const attempt = await callLaunch(state, record);
  if (attempt.outcome === "failed" && releasable(record))
    release(state, record);
  return outcome(record, attempt, false);
}

/**
 * How a launch claims its stage where another host reads it
 * (`shared-launches.ts`): the claim, or why it was refused; and its release
 * when the launch starts nothing.
 */
export interface LaunchClaimer {
  /** `replay` claims a record already made once; `uncertain` marks a refusal that is no other claim's standing (a read that failed), which gives nothing back. */
  claim(
    record: LaunchRecord,
    replay?: boolean,
  ): Promise<{ claim: number } | { refused: string; uncertain?: boolean }>;
  release(record: LaunchRecord, claim: number): Promise<void>;
}

/**
 * Write the record, hold its slot, claim the launch through `claimer` where
 * one is given, then call `launch` under its token. A claim refused, or a
 * launch the runtime answered it did not start, gives the slot back, and
 * the claim with it.
 */
export async function startRecord(
  state: ApplyState,
  record: LaunchRecord,
  slots: Slots,
  claimer?: LaunchClaimer,
): Promise<LaunchOutcome> {
  if (!holdRecord(state, record, slots)) {
    return {
      target: targetOfRecord(record),
      action: record.action,
      outcome: "refused",
      account: record.account,
      record: null,
      detail: RESERVATION_NOT_KEPT,
    };
  }
  const taken = claimer === undefined ? null : await claimer.claim(record);
  if (taken !== null && "refused" in taken) {
    if (record.cancelledAt !== undefined) dropPendingRecord(state, record);
    else dropRecord(state, record);
    return {
      target: targetOfRecord(record),
      action: record.action,
      outcome: "refused",
      account: record.account,
      record: null,
      detail: taken.refused,
    };
  }
  const launched = await launchHeld(state, record);
  const gone = !state.records.some((r) => r.record.id === record.id);
  if (taken !== null && gone) await claimer?.release(record, taken.claim);
  return launched;
}
