/**
 * A drive whose ledger still says `running` while this host shows its
 * driver's run ended: as the dispatcher reads it (`sources/silent-driver.ts`),
 * inside the lease window as past it, wherever no launch and no live lock
 * holds the drive. Such a drive is stopped (its driver died), and what it
 * waits on is a person's act, never a wait: the takeover the dispatcher
 * makes at its next tick where one dispatches the repository, or a re-arm a
 * person sends.
 */
import {
  type DriverPresence,
  driverPresence,
} from "../../dispatch/lib/sources/silent-driver.ts";
import type { Ledger } from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { personWait, type WaitsOn } from "./answer.ts";
import type { PullDoc } from "./forge.ts";

/** What this host shows of a running ledger's driver that only its ledger says runs (`ledgerOnly`); `null` for any other ledger. */
export async function runningPresence(
  ledger: Ledger | null,
  doc: PullDoc,
  ledgerOnly: boolean,
): Promise<DriverPresence | null> {
  if (
    ledger === null ||
    doc.state !== "OPEN" ||
    !ledgerOnly ||
    ledger.driver.state !== "running" ||
    ledger.driver.personStop !== undefined
  )
    return null;
  return driverPresence(doc.number, ledger);
}

/** What this host showed of a driver it shows gone; `null` when it does not. */
export function diedOf(presence: DriverPresence | null): DriverPresence | null {
  return presence?.gone === true ? presence : null;
}

/** The words a drive whose driver died adds to its state. */
export function diedDetail(presence: DriverPresence): string {
  return `its driver died: this host shows its run ended (${presence.why})`;
}

/**
 * What a drive whose driver died waits on: the person's act a spent or
 * settled takeover (`spent`) leaves, else a re-arm, which the dispatcher's
 * takeover makes unneeded where one dispatches the repository (`dispatched`).
 */
export function goneDriverWait(
  presence: DriverPresence,
  spent: string | null,
  dispatched: boolean,
  address: string,
): WaitsOn {
  if (spent !== null) return personWait("re-arm", spent);
  const rearm = `jig send ${address} rearm`;
  return personWait(
    "re-arm",
    dispatched
      ? `${diedDetail(presence)}: the dispatcher takes it over at its next tick, once per ledger state and within the pull request's recovery budget, and drive.ts --take-over decides; if it does not, re-arm it with ${rearm}`
      : `${diedDetail(presence)}, and no dispatcher here takes it over: re-arm it with ${rearm}`,
  );
}
