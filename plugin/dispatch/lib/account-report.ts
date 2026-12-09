/** The account weights a tick reports, including reasons an effective weight is zero. */
import {
  effectiveAccountWeight,
  hostCodexOptIn,
  notAdmitted,
  slotTable,
  type Slots,
  type CodexOptIn,
} from "./accounts.ts";
import { passTimeoutSeconds } from "../../skills/drive-pr/scripts/lib/driver/settings.ts";
import { driversOf, type HostDrivers } from "./host-drivers.ts";
import type { AccountWeights } from "./local-weights.ts";
import type { MachineConfig } from "./machine-config.ts";
import type { ReadRecord } from "./launches.ts";
import { type ServedStage, stageAccounts } from "./account-stages.ts";
import { pickupTierAccounts, type Tier } from "./account-tiers.ts";
import { formatWallBlock } from "./account-reserve.ts";

export interface AccountWeightReport {
  account: string;
  configured: number | null;
  effective: number;
  reason: string;
  /** The launching stages the account serves, when the machine file narrows them. */
  stages?: ServedStage[];
  /** The pickup complexity tiers the account serves, when the machine file narrows them. */
  tiers?: Tier[];
}

export function weightReport(
  slots: Slots,
  refusal: string | null = null,
): AccountWeightReport {
  const why =
    refusal ??
    (slots.wallUnrecorded
      ? "wall not recorded"
      : slots.wall !== null
        ? formatWallBlock(slots.wall)
        : slots.held >= slots.account.maxPerAccount
          ? "at safety ceiling"
          : null);
  const source = slots.account.maxPerAccountSource;
  const reasons = [
    ...(why === null ? [] : [why]),
    slots.weight.reason,
    ...(source === undefined ? [] : [`max_per_account from ${source}`]),
  ];
  return {
    account: slots.account.name,
    configured: slots.weight.configured,
    effective: effectiveAccountWeight(slots, refusal),
    reason: reasons.join("; "),
    ...(slots.account.stages === undefined
      ? {}
      : { stages: [...slots.account.stages] }),
    ...(slots.account.tiers === undefined
      ? {}
      : { tiers: [...slots.account.tiers] }),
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
