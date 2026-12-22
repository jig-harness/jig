/**
 * The complexity tiers an account serves for pickups (`accounts[].tiers`).
 *
 * An account with no `tiers` serves every complexity tier (`simple`,
 * `standard`, `complex`). One that lists them is passed over for a pickup
 * whose derived tier is not in the list — before weights, turns, walls and
 * slots are weighed — while non-pickup stages (`rearm`, `followup`,
 * `steward`) continue to gate only on `accounts[].stages`.
 */
import type { Outcome } from "../../../../../plugin/shared/outcome.ts";
import {
  TIERS,
  type Tier,
} from "../../../../../plugin/shared/machine-file/routing-tokens.ts";
import { servedList } from "./stages.ts";

export type { Tier };

/** An account's pickup complexity tiers (`servedList`). */
export function accountTiers(
  value: unknown,
  where: string,
): Outcome<Tier[] | undefined, "invalid"> {
  return servedList(value, where, "tier", TIERS);
}
