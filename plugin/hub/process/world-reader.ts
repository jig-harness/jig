import {
  driveIsParkedOnThread,
  driveMayBeActive,
} from "../../skills/drive-pr/scripts/lib/state/ledger-activity.ts";
import { parseLedger } from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { worldReader as portableReader } from "../core/world-reader.ts";
import type { HubPorts } from "../core/ports.ts";

export function worldReader(
  ports: Pick<HubPorts, "outbound" | "clock">,
  queues: readonly string[],
) {
  return portableReader(
    ports,
    queues,
    (body) => {
      const ledger = parseLedger(body);
      return (
        ledger !== null &&
        (ledger.kind !== "ledger" || driveMayBeActive(ledger))
      );
    },
    (body) => {
      const ledger = parseLedger(body);
      return (
        ledger !== null &&
        (ledger.kind !== "ledger" ||
          driveMayBeActive(ledger) ||
          driveIsParkedOnThread(ledger))
      );
    },
  );
}
