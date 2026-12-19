/**
 * Which account an action is admitted on, by its stage: a pickup and a
 * steward pass under the pickup deadline, a re-arm, a re-drive and a
 * follow-up under the pass deadline, each among the accounts that serve its
 * stage (`accounts[].stages`); a takeover in the slot of the record it
 * replaces while that record's account serves the stage, and otherwise as a
 * new launch of the stage would be. A repair re-drive (a conflict stop or a
 * spent CI-repair budget) passes over accounts that escalate repairs
 * (`accounts[].escalate_repairs`) while an account that does not could take
 * it, and waits for that account rather than run on an escalating one
 * (`repair-routing.ts`).
 */
import {
  type Admission,
  admitRearm,
  admitHostDriverTakeover,
  admitTakeover,
  type CodexOptIn,
  hasFullAccount,
  type Slots,
  slotsOf,
} from "../accounts.ts";
import { unrecordedDrivers, type HostDrivers } from "../host-drivers.ts";
import {
  serves,
  type ServedStage,
} from "../../../shared/machine-file/stages.ts";
import { escalatesRepairs } from "../../../shared/machine-file/escalation.ts";
import {
  escalationWait,
  hasNonEscalatingSeat,
  isRepairAction,
  repairScope,
} from "../repair-routing.ts";
import type { ReadRecord } from "../launches.ts";
import type { MachineAccount } from "../machine-config.ts";
import type { RotationCursors } from "../account-cursor.ts";
import type { AllowList } from "../../../shared/machine-file/provider-allow.ts";
import type { Action, LaunchOutcome } from "../types.ts";

export type AccountAdmission =
  /** `excluded`: the accounts admission set aside on its way to `slots` (a preflight hold, a failed identity check). */
  | { slots: Slots; excluded?: ReadonlySet<string> }
  | { outcome: LaunchOutcome; capacity?: "accounts" | "load" };

/** What admission reads of a tick's state. */
export interface AdmissionState {
  table: Slots[];
  last: string | null;
  records: ReadRecord[];
  codexOptIn: CodexOptIn;
  passDeadlineSec: number;
  drivers?: HostDrivers;
  /** Scoped cursors saved by launch-history pruning, when the tick loaded them. */
  rotationCursors?: RotationCursors;
}

/**
 * Whether a takeover runs as a new launch of its stage rather than in the
 * replaced record's slot: that record's account is listed and does not serve
 * the stage, or a repair re-drive's takeover whose replaced record's account
 * escalates repairs while an account that does not could take it. Such a
 * takeover may try the next account after an identity check fails, as a
 * re-arm does. It reads the table, the action and the tick's scope — the
 * accounts set aside and the repository's allow list — so it scopes the
 * escalation seat check exactly as the repair re-drive's own admission does.
 */
function takeoverMoves(
  state: AdmissionState,
  action: Action,
  excluded: ReadonlySet<string> = new Set(),
  allowed?: AllowList,
): boolean {
  if (action.takeover === undefined) return false;
  const replaced = state.records.find((r) => r.record.id === action.takeover);
  if (replaced === undefined) return false;
  const own = slotsOf(state.table, replaced.record);
  return (
    own !== undefined &&
    (!serves(own.account, action.stage) ||
      (isRepairAction(repairCause(state, action)) &&
        escalatesRepairs(own.account) &&
        hasNonEscalatingSeat(
          state.table,
          passLaunch(state, "rearm", allowed),
          excluded,
        )))
  );
}

/** The headless pass a `stage` launch of this tick is, under the pass deadline, before any repository's allow list. */
function passLaunch(
  state: AdmissionState,
  stage: ServedStage,
  allowed?: AllowList,
) {
  return {
    kind: "pass" as const,
    deadlineSec: state.passDeadlineSec,
    codex: state.codexOptIn,
    stage,
    ...(allowed === undefined ? {} : { allowed }),
  };
}

/**
 * The repair cause `action` routes by: its own, or the cause of the launch
 * record a takeover replaces. A takeover planned from a silent ledger carries
 * no cause of its own, while the record it replaces kept the drive's.
 */
export function redriveOf(
  state: Pick<AdmissionState, "records">,
  action: Pick<Action, "redrive" | "takeover">,
): Action["redrive"] | undefined {
  if (action.redrive !== undefined) return action.redrive;
  if (action.takeover === undefined) return undefined;
  return (
    state.records.find((r) => r.record.id === action.takeover)?.record
      .redrive ?? undefined
  );
}

/** `action` as the repair routing reads it, with a takeover's replaced-record cause. */
function repairCause(
  state: AdmissionState,
  action: Action,
): Pick<Action, "stage" | "redrive"> {
  const redrive = redriveOf(state, action);
  return { stage: action.stage, ...(redrive === undefined ? {} : { redrive }) };
}

/** Whether a failed identity check leaves the account whose takeover slot remains occupied. */
export function keepsTakeoverAccount(
  state: AdmissionState,
  action: Action,
  holderAccount: string | null | undefined,
  account: string,
  excluded: ReadonlySet<string> = new Set(),
  allowed?: AllowList,
): boolean {
  return (
    (action.takeover !== undefined &&
      !takeoverMoves(state, action, excluded, allowed)) ||
    holderAccount === account
  );
}

/** Which wait a bound rearm may attribute to account-slot capacity. */
export function waitsForRearmSlot(
  state: AdmissionState,
  action: Action,
  excluded: ReadonlySet<string>,
  allowed?: AllowList,
): boolean {
  // A takeover that keeps its replaced record's slot is admitted on that account alone, so only that account's capacity is the wait.
  let table = state.table;
  if (
    action.takeover !== undefined &&
    !takeoverMoves(state, action, excluded, allowed)
  ) {
    const replaced = state.records.find((r) => r.record.id === action.takeover);
    const own =
      replaced === undefined
        ? undefined
        : slotsOf(state.table, replaced.record);
    if (own === undefined) return false;
    table = [own];
  }
  // The repository's provider policy scopes capacity as it scopes admission.
  const launch = passLaunch(state, "rearm", allowed);
  return (
    action.evidence?.rearm === true &&
    hasFullAccount(
      table,
      {
        ...launch,
        ...repairScope(table, repairCause(state, action), launch, excluded),
      },
      excluded,
    )
  );
}

/** The listed account a takeover's unrecorded live driver on this clone bills, when its account is not set aside. */
function takeoverHolderAccount(
  state: AdmissionState,
  action: Action,
  excluded: ReadonlySet<string>,
  clone: string | null | undefined,
): MachineAccount | undefined {
  const drivers = state.drivers;
  if (action.takeoverHolder === undefined || !drivers?.ok || clone == null)
    return undefined;
  const pr = Number(action.target.replace("PR #", ""));
  const name = unrecordedDrivers(
    state.table.map((slots) => slots.account),
    state.records,
    drivers.value,
  ).find((d) => d.driver.pr === pr && d.driver.clone === clone)?.account;
  return name == null || excluded.has(name)
    ? undefined
    : state.table.find((slots) => slots.account.name === name)?.account;
}

export function admission(
  state: AdmissionState,
  action: Action,
  excluded: ReadonlySet<string>,
  pickupDeadlineSec: number,
  clone?: string | null,
  allowed?: AllowList,
): Admission {
  const codex = state.codexOptIn;
  const scope = allowed === undefined ? {} : { allowed };
  const stage = action.stage as ServedStage;
  const repair = repairScope(
    state.table,
    repairCause(state, action),
    passLaunch(state, stage, allowed),
    excluded,
  );
  const holder = takeoverHolderAccount(state, action, excluded, clone);
  if (
    holder !== undefined &&
    serves(holder, stage) &&
    !(repair.passOverEscalating && escalatesRepairs(holder))
  )
    return admitHostDriverTakeover(
      state.table,
      holder.name,
      state.passDeadlineSec,
      codex,
      stage,
      allowed,
    );
  // A pickup is a headless pass under its own deadline (`dispatch.pickup_deadline`).
  if (stage === "pickup" || stage === "steward")
    return admitRearm(
      state.table,
      state.last,
      {
        kind: "pass",
        deadlineSec: pickupDeadlineSec,
        codex,
        stage,
        ...(stage === "pickup" && action.tier !== undefined
          ? { tier: action.tier }
          : {}),
        ...scope,
      },
      excluded,
      state.records,
      state.rotationCursors,
    );
  // A follow-up is a headless pass, admitted as a drive's pass is: under the pass deadline it runs under.
  if (
    action.takeover === undefined ||
    takeoverMoves(state, action, excluded, allowed)
  ) {
    const admitted = admitRearm(
      state.table,
      state.last,
      {
        kind: "pass",
        deadlineSec: state.passDeadlineSec,
        codex,
        stage,
        ...scope,
        ...repair,
      },
      excluded,
      state.records,
      state.rotationCursors,
    );
    return "waits" in admitted
      ? { waits: escalationWait(admitted.waits, repair) }
      : admitted;
  }
  const replaced = state.records.find((r) => r.record.id === action.takeover);
  return replaced === undefined
    ? { waits: `the launch record ${action.takeover} it replaces is gone` }
    : admitTakeover(
        state.table,
        replaced,
        state.passDeadlineSec,
        codex,
        allowed,
      );
}
