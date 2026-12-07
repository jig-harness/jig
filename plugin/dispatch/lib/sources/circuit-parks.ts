/** The circuit parks a parked drive can wait on, which ask a person whether the pull request is driven any further. */
import {
  DIVERGENCE_PARK,
  ROUND_CEILING_PARK,
} from "../../../skills/drive-pr/scripts/lib/driver/circuit-park.ts";

const CIRCUIT_PARKS: ReadonlySet<string> = new Set([
  ROUND_CEILING_PARK,
  DIVERGENCE_PARK,
]);

/** Whether a park's key names a circuit park (`round-ceiling`, `divergence-stop`). */
export function isCircuitPark(key: string): boolean {
  return CIRCUIT_PARKS.has(key);
}
