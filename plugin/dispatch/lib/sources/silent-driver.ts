/**
 * A running ledger's class beside what this host shows of its driver
 * (drive-pr's `driver/host-presence.ts`), which can show a driver gone or
 * alive whatever its heartbeat says: one that died moments after it wrote its
 * ledger is silent at once, so the plan may take the drive over although no
 * launch record of this machine and no launch claim of another host's started
 * it; and one that still runs here, whose beats alone do not reach the forge,
 * is not taken over at the short lease window.
 */
import type { DriverPresence } from "../../../skills/drive-pr/scripts/lib/driver/host-presence.ts";
import { stallThresholdMs } from "../../../skills/drive-pr/scripts/lib/doctor.ts";
import type { Ledger } from "../../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { parseMs } from "../../../shared/time.ts";
import type { Classified } from "./ledgers.ts";

export {
  type DriverPresence,
  driverPresence,
} from "../../../skills/drive-pr/scripts/lib/driver/host-presence.ts";

/** A running ledger's class once this host has looked for its driver; any other class as it is. */
export function withPresence(
  classified: Classified,
  presence: DriverPresence | null,
  ledger: Pick<Ledger, "driver">,
  nowMs: number,
): Classified {
  if (
    presence === null ||
    (classified.class !== "silent" && classified.class !== "driven")
  )
    return classified;
  if (presence.gone)
    return {
      class: "silent",
      why: `${classified.why}, but this host shows its driver's run ended`,
    };
  return classified.class === "silent" &&
    presence.alive === true &&
    nowMs - parseMs(ledger.driver.heartbeat) <= stallThresholdMs()
    ? {
        class: "driven",
        why: `${classified.why}, but this host shows its driver still running`,
      }
    : classified;
}
