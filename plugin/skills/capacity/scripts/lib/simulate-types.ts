/**
 * The shapes the capacity simulator reads and gives (`simulate.ts`, which
 * re-exports them). Types only: the page inlines `simulate.ts` with its
 * type imports removed, so nothing here may exist at run time.
 */
import type { SimTier } from "./simulate.ts";

export interface CatalogSource {
  url: string;
  /** The day the page was read, `YYYY-MM-DD`. */
  readOn: string;
}

export interface TokenPrices {
  /** Prices per million tokens; `null` where the vendor states none. */
  uncached: number | null;
  cacheWrite: number | null;
  cacheRead: number | null;
  output: number | null;
  currency: string;
  source: CatalogSource;
}

export interface CatalogPlan {
  id: string;
  vendor: string;
  name: string;
  billing: "flat" | "per-token";
  /** A flat plan's price a month for one account; `null` amount when unverified. */
  price: {
    amount: number | null;
    currency: string;
    source: CatalogSource | null;
  };
  /** A per-token plan's prices. */
  tokenPrices: TokenPrices | null;
  tiers: SimTier[];
  /** Tokens one account serves a week; `null` when unknown. */
  weeklyTokens: number | null;
  /** Accounts one person may hold; `null` when the vendor states no number. */
  seatLimitPerPerson: number | null;
  /** The usage the vendor states, as written; shown, never computed with. */
  allowance: { text: string; source: CatalogSource } | null;
  constraints: {
    text: string;
    source: CatalogSource;
    /** The count of accounts above which the constraint is shown. */
    appliesAbove: number;
  }[];
}

export interface CatalogTrap {
  id: string;
  /** A regular expression a model identifier is matched against, ignoring case. */
  model: string;
  /** The plans the trap is about. */
  plans: string[];
  text: string;
  sources: CatalogSource[];
}

export interface Catalog {
  version: 1;
  plans: CatalogPlan[];
  traps: CatalogTrap[];
  /** Which plan each of the snapshot's accounts is on, by account name. */
  accounts: Record<string, string>;
}

export interface MixLine {
  /** A catalog plan's id, or `account:<name>` for an account no plan names. */
  plan: string;
  count: number;
  /** Overrides the plan's weekly tokens for this line. */
  weeklyTokens?: number | null;
  /** `weeklyTokens` is only a floor. */
  atLeast?: boolean;
}

export interface Scenario {
  devMultiplier: number;
  mix: MixLine[];
  /** The monthly budget; `null` for none. */
  budget: number | null;
  budgetCurrency: string;
  /** People the accounts belong to, for seat limits. */
  persons: number;
}

export interface Warning {
  kind:
    | "budget"
    | "seat-limit"
    | "constraint"
    | "spof"
    | "trap"
    | "assumption"
    | "unknown";
  text: string;
  /** The vendor pages the warning rests on; none for one the simulator works out. */
  sources: CatalogSource[];
}

export interface TierResult {
  tier: SimTier;
  demand: number;
  served: number;
  deficit: number;
  /** What the lines that cover the tier still have after the allocation; `null` when one of them serves without a cap. */
  surplus: number | null;
}

export interface LineResult {
  plan: string;
  label: string;
  count: number;
  capacity: number | null;
  used: number;
  /** Monthly cost; `null` when a price is unknown. */
  monthlyCost: number | null;
  currency: string;
}

export interface SimResult {
  multiplier: number;
  tiers: TierResult[];
  lines: LineResult[];
  /** The largest multiplier the mix serves with no deficit, to two places; `MAX_MULTIPLIER` when it serves all of them. */
  maxSustainable: number;
  /** What runs out first above `maxSustainable`; `null` when nothing does. */
  bottleneck: Bottleneck | null;
  /** The lines of unknown capacity that could raise `maxSustainable`, which is then a lower bound; none when it holds whatever they serve. */
  unsized: string[];
  /** The tiers whose deficit a line of unknown capacity could reduce: their deficit is an upper bound, and what is served a lower one. */
  openTiers: SimTier[];
  /** The tiers a line of unknown capacity covers: what is left for them is at least what is shown. */
  roomTiers: SimTier[];
  monthlyCost: number | null;
  warnings: Warning[];
  /** What the report could not read, which the results leave out (`snapshotGaps`). */
  gaps: string[];
  /** Whether some usage is missing, so demand is at least what is shown and `maxSustainable` at most. */
  usagePartial: boolean;
  /** Whether every line's capacity and price is known and the report read whole. */
  complete: boolean;
}

/**
 * What runs out first as the multiplier rises: the lines whose capacity is
 * spent (the pool), the tier of the work that fills most of it, and the
 * stage that brings most of that tier's work. With no line spent, the pool
 * is empty and the tier is one no line covers.
 */
export interface Bottleneck {
  pool: string[];
  tier: SimTier;
  stage: string;
}
