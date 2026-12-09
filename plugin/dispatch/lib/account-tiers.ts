/**
 * The complexity tiers an account serves for pickups (`accounts[].tiers`).
 *
 * An account with no `tiers` serves every complexity tier (`simple`,
 * `standard`, `complex`). One that lists them is passed over for a pickup
 * whose derived tier is not in the list — before weights, turns, walls and
 * slots are weighed — while non-pickup stages (`rearm`, `followup`,
 * `steward`) continue to gate only on `accounts[].stages`.
 */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  TIERS,
  type Tier,
} from "../../skills/do-item/scripts/lib/routing-fields.ts";
import { serves, type ServedStage } from "./account-stages.ts";

export { TIERS, type Tier };

type Checked<T> = Outcome<T, "invalid">;

function invalid(reason: string): Checked<never> {
  return failed("invalid", reason);
}

/**
 * An account's pickup complexity tiers: `undefined` when left out (every
 * tier), else a nonempty list of distinct tiers from `simple`, `standard`,
 * `complex`. `where` names the account in the reason.
 */
export function accountTiers(
  value: unknown,
  where: string,
): Checked<Tier[] | undefined> {
  if (value === undefined) return ok(undefined);
  const known = TIERS.join(", ");
  if (!Array.isArray(value))
    return invalid(`${where} must be a list of tiers from ${known}`);
  if (value.length === 0)
    return invalid(
      `${where} is empty: list the tiers the account serves from ${known}, or leave it out to serve every one`,
    );
  const seen = new Set<unknown>();
  for (const tier of value) {
    if (typeof tier !== "string")
      return invalid(`${where} must list tier names from ${known}`);
    if (!(TIERS as readonly unknown[]).includes(tier))
      return invalid(
        `${where} names an unknown tier ${tier}: an account serves ${known}`,
      );
    if (seen.has(tier)) return invalid(`${where} lists ${tier} twice`);
    seen.add(tier);
  }
  return ok(value as Tier[]);
}

/** Whether an account serves `tier` for pickups: every account serves every tier its file does not narrow. */
export function servesTier(
  account: { tiers?: readonly Tier[] | undefined },
  tier: Tier,
): boolean {
  return account.tiers === undefined || account.tiers.includes(tier);
}

/** Whether an account serves a launch of `stage` (and, for `pickup`, `tier` when known). */
export function servesLaunch(
  account: {
    stages?: readonly ServedStage[] | undefined;
    tiers?: readonly Tier[] | undefined;
  },
  stage: string,
  tier?: Tier,
): boolean {
  if (!serves(account, stage)) return false;
  return stage !== "pickup" || tier === undefined || servesTier(account, tier);
}

/** Why an account is passed over for a pickup's `tier`; `null` when it serves it or no tier is named. */
export function tierRefusal(
  account: { tiers?: readonly Tier[] | undefined },
  tier: Tier | undefined,
): string | null {
  return tier === undefined || servesTier(account, tier)
    ? null
    : `serves ${(account.tiers ?? []).join(", ")}, not ${tier}`;
}

/** Why an account is passed over for `launch`'s stage or (for pickups) complexity tier; `null` when eligible. */
export function launchEligibilityRefusal(
  account: {
    stages?: readonly ServedStage[] | undefined;
    tiers?: readonly Tier[] | undefined;
  },
  launch: { stage?: ServedStage; tier?: Tier },
): string | null {
  if (launch.stage !== undefined && !serves(account, launch.stage))
    return `serves ${(account.stages ?? []).join(", ")}, not ${launch.stage}`;
  if (launch.stage === "pickup" && launch.tier !== undefined)
    return tierRefusal(account, launch.tier);
  return null;
}

/** Why no listed account serves `launch`'s stage or pickup complexity tier at all; `null` when at least one does. */
export function unservedReason(
  table: ReadonlyArray<{
    account: {
      stages?: readonly ServedStage[] | undefined;
      tiers?: readonly Tier[] | undefined;
    };
  }>,
  launch: { stage?: ServedStage; tier?: Tier },
): string | null {
  const stage = launch.stage;
  if (stage === undefined || table.length === 0) return null;
  if (table.every((s) => !serves(s.account, stage)))
    return `no account serves the ${stage} stage`;
  if (
    stage === "pickup" &&
    launch.tier !== undefined &&
    table.every((s) => !servesLaunch(s.account, "pickup", launch.tier))
  )
    return `no account serves the ${launch.tier} tier for pickup`;
  return null;
}

/** The accounts that serve `pickup` at each complexity tier, by name. */
export function pickupTierAccounts(
  accounts: ReadonlyArray<{
    name: string;
    stages?: readonly ServedStage[] | undefined;
    tiers?: readonly Tier[] | undefined;
  }>,
): Record<Tier, string[]> {
  const out = {} as Record<Tier, string[]>;
  for (const tier of TIERS)
    out[tier] = accounts
      .filter((a) => serves(a, "pickup") && servesTier(a, tier))
      .map((a) => a.name);
  return out;
}
