/** The driver metadata shared by ledger publication and park admission. */
import type { LedgerDriver } from "./ledger.ts";
import type { LedgerDriverEnv } from "./ledger-mirror.ts";
import { personStopFor } from "./person-stop.ts";
import { LEDGER_BEAT_SECONDS } from "../../../../../../../plugin/shared/liveness.ts";
import { currentIso } from "../../../../../../../plugin/shared/time.ts";

export function ledgerDriverRecord(
  driver: LedgerDriverEnv | null,
  stateDir: string | undefined,
  pr: string,
): LedgerDriver {
  return {
    actor: driver?.actor ?? "park-admission",
    clone: driver?.clone ?? "park-admission",
    recoveryVersion: 1,
    ...(stateDir === undefined
      ? {}
      : personStopFor(stateDir, pr, driver?.started)),
    heartbeat: currentIso(),
    state: driver?.stopped === undefined ? "running" : "stopped",
    ...(typeof driver?.stopped === "number" ? { exit: driver.stopped } : {}),
    ...(driver?.started === undefined ? {} : { started: driver.started }),
    ...(driver?.floor == null ? {} : { position: driver.floor }),
    ...runningFields(driver),
  };
}

/**
 * What a running ledger says of how long its driver may be silent: its beat,
 * or why it ended with its locks kept. Such a driver beats no more, so it
 * declares no beat and its ledger keeps the long lease window.
 */
function runningFields(
  driver: LedgerDriverEnv | null,
): Pick<LedgerDriver, "beatSeconds" | "retained"> {
  if (driver === null || driver.stopped !== undefined) return {};
  if (driver.retained !== undefined) return { retained: driver.retained };
  return driver.beats === true ? { beatSeconds: LEDGER_BEAT_SECONDS } : {};
}
