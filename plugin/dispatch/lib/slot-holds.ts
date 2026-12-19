/**
 * The slots an account's launches hold, in total and per launching stage:
 * its launch records that hold their stage, a takeover and the record it
 * replaces on the same account counted once (under the replaced record's
 * stage), and the live drivers on the host that no such record accounts for,
 * each a drive's and so counted under `rearm` (`host-drivers.ts`).
 */
import { accountOf } from "./account-of.ts";
import { launchStage } from "./account-cursor.ts";
import { shiftStageHeld, type StageHeld } from "./account-stage-caps.ts";
import type { ServedStage } from "../../shared/machine-file/stages.ts";
import {
  type HostDriver,
  type HostDrivers,
  unrecordedDriverMatches,
  unrecordedDrivers,
} from "./host-drivers.ts";
import { holds, type LaunchRecord, type ReadRecord } from "./launches.ts";
import type { MachineAccount } from "./machine-config.ts";

/**
 * Whether `record` is a takeover that shares the slot of the record it
 * replaces: that record still holds, on the same account. A takeover
 * admitted on another account holds a slot of its own there.
 */
function sharesSlot(
  accounts: MachineAccount[],
  holding: ReadonlyMap<string, LaunchRecord>,
  record: LaunchRecord,
): boolean {
  const replaced =
    record.replaces === null ? undefined : holding.get(record.replaces);
  return (
    replaced !== undefined &&
    accountOf(accounts, replaced) === accountOf(accounts, record)
  );
}

/** The records that hold their slot, by id. */
export function holdingRecords(
  records: readonly ReadRecord[],
): Map<string, LaunchRecord> {
  return new Map(
    records.filter((r) => holds(r.state)).map((r) => [r.record.id, r.record]),
  );
}

/** One account's held slots: the total and each launching stage's share of it. */
export interface Held {
  held: number;
  heldByStage: StageHeld;
}

/** Count (`1`) or give back (`-1`) one slot of `stage` on an account, never below zero. */
export function shiftHeld(
  slots: { held: number; heldByStage?: StageHeld },
  stage: ServedStage,
  sign: 1 | -1,
): void {
  slots.held = Math.max(0, slots.held + sign);
  shiftStageHeld(slots, stage, sign);
}

/** The slots a set of records and the live drivers none of them accounts for hold, per listed account name. */
export function heldByAccount(
  accounts: MachineAccount[],
  records: ReadRecord[],
  drivers: readonly HostDriver[],
): Map<string, Held> {
  const holding = holdingRecords(records);
  const held = new Map<string, Held>();
  const count = (name: string, stage: ServedStage): void => {
    const entry = held.get(name) ?? { held: 0, heldByStage: {} };
    shiftHeld(entry, stage, 1);
    held.set(name, entry);
  };
  for (const record of holding.values()) {
    if (sharesSlot(accounts, holding, record)) continue;
    const name = accountOf(accounts, record);
    if (name !== null) count(name, launchStage(record));
  }
  for (const { account, driver } of unrecordedDrivers(
    accounts,
    records,
    drivers,
  ))
    if (
      [...holding.values()].some(
        (record) =>
          accountOf(accounts, record) === account &&
          record.replacesHostDriver?.clone === driver.clone &&
          record.replacesHostDriver.pr === driver.pr &&
          record.replacesHostDriver.since === driver.since,
      )
    )
      continue;
    else if (account !== null) count(account, "rearm");
  return held;
}

/** Count (`1`) or give back (`-1`) the slot a record holds under its stage, on its account's slots when the machine file lists them. */
export function shiftRecordHeld(
  slots: { held: number; heldByStage?: StageHeld } | undefined,
  record: Pick<LaunchRecord, "action">,
  sign: 1 | -1,
): void {
  if (slots !== undefined) shiftHeld(slots, launchStage(record), sign);
}

/** Whether a takeover shares the slot of the record or live host driver it replaces on the same account. */
export function sharesAnySlot(
  accounts: MachineAccount[],
  records: readonly ReadRecord[],
  drivers: HostDrivers | undefined,
  record: LaunchRecord,
): boolean {
  if (
    record.replaces !== null &&
    sharesSlot(accounts, holdingRecords(records), record)
  )
    return true;
  return drivers?.ok === true && record.replacesHostDriver !== undefined
    ? unrecordedDriverMatches(
        accounts,
        records,
        drivers.value,
        accountOf(accounts, record) ?? undefined,
        record.replacesHostDriver,
      )
    : false;
}

/**
 * Take a record out of the slot counts: its own slot goes back unless it
 * shared one, and a holding takeover that replaced it now holds the slot
 * under its own stage. `records` is the set after the removal.
 */
export function releaseRecordHeld(
  accounts: MachineAccount[],
  slots: { held: number; heldByStage?: StageHeld } | undefined,
  records: readonly ReadRecord[],
  removed: LaunchRecord,
  shared: boolean,
): void {
  if (shared) return;
  shiftRecordHeld(slots, removed, -1);
  for (const { record } of records.filter((r) => holds(r.state)))
    if (
      record.replaces === removed.id &&
      accountOf(accounts, record) === accountOf(accounts, removed)
    )
      shiftRecordHeld(slots, record, 1);
}
