/** The account weights a tick reports, including reasons an effective weight is zero. */
import {
  dispatchCap,
  effectiveAccountWeight,
  hostCodexOptIn,
  notAdmitted,
  reservedForWorkers,
  slotTable,
  type Slots,
  type CodexOptIn,
  workerSlotsHeld,
} from "./accounts.ts";
import { passTimeoutSeconds } from "../../skills/drive-pr/scripts/lib/driver/settings.ts";
import { driversOf, type HostDrivers } from "./host-drivers.ts";
import type { AccountWeights } from "./local-weights.ts";
import type { MachineConfig } from "./machine-config.ts";
import type { ReadRecord } from "./launches.ts";
import {
  type ServedStage,
  stageAccounts,
} from "../../shared/machine-file/stages.ts";
import {
  narrowing,
  pickupTierAccounts,
  type Tier,
} from "../../shared/machine-file/tiers.ts";
import { formatWallBlock } from "./account-reserve.ts";
import { stageCapSummary } from "./account-stage-caps.ts";

export interface AccountWeightReport {
  account: string;
  configured: number | null;
  effective: number;
  reason: string;
  /** The launching stages the account serves, when the machine file narrows them. */
  stages?: ServedStage[];
  /** The pickup complexity tiers the account serves, when the machine file narrows them. */
  tiers?: Tier[];
  /** Active worker slot leases on the account, counted against its cap; absent from a line written before worker slots were counted. */
  workerHeld?: number;
  /** The slots the account keeps free for `jig worker`; absent when 0. */
  reserveForWorkers?: number;
  /** Why the host's worker leases could not be read; the account admits no new launch until they read. */
  workerLeasesUnread?: string;
}

/** Why a launch is admitted on `slots` with no effective weight, or `null` when it can be. */
function weightWhy(slots: Slots, refusal: string | null): string | null {
  if (refusal !== null) return refusal;
  if (slots.wallUnrecorded) return "wall not recorded";
  if (slots.wall !== null) return formatWallBlock(slots.wall);
  if (slots.workerLeasesUnread !== undefined)
    return `worker leases could not be read (${slots.workerLeasesUnread})`;
  if (slots.held >= dispatchCap(slots.account)) {
    const reserved = reservedForWorkers(slots.account);
    return reserved === 0
      ? "at safety ceiling"
      : `at its dispatch ceiling (${reserved} reserved for workers)`;
  }
  const worker = workerSlotsHeld(slots);
  return slots.held + worker >= slots.account.maxPerAccount
    ? `worker leases hold ${worker} of its ${slots.account.maxPerAccount} slots`
    : null;
}

export function weightReport(
  slots: Slots,
  refusal: string | null = null,
): AccountWeightReport {
  const reserved = reservedForWorkers(slots.account);
  const worker = workerSlotsHeld(slots);
  const why = weightWhy(slots, refusal);
  const source = slots.account.maxPerAccountSource;
  const capped = stageCapSummary(slots);
  const reasons = [
    ...(why === null ? [] : [why]),
    slots.weight.reason,
    ...(source === undefined ? [] : [`max_per_account from ${source}`]),
    ...(capped === null ? [] : [capped]),
  ];
  return {
    account: slots.account.name,
    configured: slots.weight.configured,
    effective: effectiveAccountWeight(slots, refusal),
    reason: reasons.join("; "),
    workerHeld: worker,
    ...(reserved === 0 ? {} : { reserveForWorkers: reserved }),
    ...(slots.workerLeasesUnread === undefined
      ? {}
      : { workerLeasesUnread: slots.workerLeasesUnread }),
    ...narrowing(slots.account),
  };
}

/** Every account is present even when there is no wanted work to launch. */
export function accountsReport(
  machine: MachineConfig | null,
  input: {
    records: ReadRecord[];
    nowMs: number;
    weights?: AccountWeights | undefined;
    drivers?: HostDrivers | undefined;
    table?: Slots[];
    passDeadlineSec?: number;
    codexOptIn?: CodexOptIn;
  },
) {
  if (machine === null) return {};
  const refused = notAdmitted(
    machine.accounts,
    input.passDeadlineSec ?? passTimeoutSeconds(),
    input.codexOptIn ?? hostCodexOptIn(),
  );
  return {
    ...(refused.length === 0 ? {} : { accountsNotAdmitted: refused }),
    stageAccounts: stageAccounts(machine.accounts),
    pickupTierAccounts: pickupTierAccounts(machine.accounts),
    accountWeights: (
      input.table ??
      slotTable(
        machine.accounts,
        input.records,
        input.nowMs,
        undefined,
        input.weights,
        driversOf(input.drivers),
        machine.wallBackoffMs,
      )
    ).map((slots) =>
      weightReport(
        slots,
        refused.find((entry) => entry.account === slots.account.name)?.reason ??
          null,
      ),
    ),
  };
}
