/**
 * The capacity simulator's arithmetic: what an account mix serves of a
 * week's work when development (`pickup`) throughput is scaled, from a
 * `capacity-snapshot/v1` report and the plan catalog. The HTML page runs
 * this file itself, transpiled and inlined by `render.ts`, so the page and
 * the tests run one copy of it. It therefore imports nothing at run time
 * (type imports are removed when it is transpiled) and reads no clock, file
 * or network.
 *
 * - **Demand.** Each stage's tokens a week, split into model tiers by the
 *   stage's models: frontier (M0's strategic and judgment), mid (execution),
 *   mechanical (scout), and unclassified for a model outside Jig's families.
 *   The stages a pickup brings (`pickup`, `rearm`, `followup`, `takeover`,
 *   `ai-review`) scale with the development multiplier; `steward` and
 *   `interactive` stay as measured.
 * - **Supply.** Each line of the mix is a plan and a count of accounts on
 *   it, serving the tiers its plan covers with its weekly tokens; a
 *   per-token plan serves without a cap and costs what it serves. A line
 *   whose weekly tokens are unknown serves nothing, and the result says so.
 * - **Allocation.** Tier by tier, frontier first, a tier's demand is served
 *   by the lines that cover it, the narrowest flat-rate line first and the
 *   per-token lines last; what no line serves is the tier's deficit.
 * - **Guardrails.** The monthly cost against a budget, a plan's per-person
 *   seat limit and the constraints its vendor states, one account carrying
 *   most of a tier, and the traps the catalog names for a model on a plan.
 */
import type { CapacitySnapshot } from "../../../../shared/capacity/snapshot.ts";

export type SimTier = "frontier" | "mid" | "mechanical" | "unclassified";
export const SIM_TIERS: readonly SimTier[] = [
  "frontier",
  "mid",
  "mechanical",
  "unclassified",
];

/** The stages a pickup brings; every other stage is held as measured. */
export const COUPLED_STAGES: readonly string[] = [
  "pickup",
  "rearm",
  "followup",
  "takeover",
  "ai-review",
];

/** The share of a tier one account may carry before it is a single point of failure, in percent. */
export const SPOF_SHARE_PCT = 50;
/** The highest multiplier the search tries. */
export const MAX_MULTIPLIER = 10;
const WEEK_DAYS = 7;
const MONTH_WEEKS = 30 / 7;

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
  kind: "budget" | "seat-limit" | "constraint" | "spof" | "trap" | "unknown";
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

/** The used share of a weekly window under which an estimate would divide by too little, in percent. */
export const MIN_USED_PCT = 5;

/** An M0 tier as the simulator groups it. */
export function simTier(m0: string | null): SimTier {
  if (m0 === "strategic" || m0 === "judgment") return "frontier";
  if (m0 === "execution") return "mid";
  if (m0 === "scout") return "mechanical";
  return "unclassified";
}

function stageTotal(tokens: Record<string, number>): number {
  return (
    (tokens.uncached ?? 0) +
    (tokens.cacheWrite ?? 0) +
    (tokens.cacheRead ?? 0) +
    (tokens.output ?? 0) +
    (tokens.reasoning ?? 0)
  );
}

/** Each stage's tokens a week by tier, as measured. */
export function weeklyDemand(
  snapshot: CapacitySnapshot,
): { stage: string; coupled: boolean; byTier: Record<SimTier, number> }[] {
  const days = snapshot.window.days > 0 ? snapshot.window.days : 1;
  return snapshot.stages.map((s) => {
    const byTier: Record<SimTier, number> = {
      frontier: 0,
      mid: 0,
      mechanical: 0,
      unclassified: 0,
    };
    for (const m of s.models)
      byTier[simTier(m.tier)] +=
        (stageTotal(m.tokens as unknown as Record<string, number>) *
          WEEK_DAYS) /
        days;
    const stage = s.tier === undefined ? s.stage : `${s.stage}:${s.tier}`;
    return { stage, coupled: COUPLED_STAGES.includes(s.stage), byTier };
  });
}

/** The demand by tier and stage at `multiplier`. */
export function demandAt(
  demand: ReturnType<typeof weeklyDemand>,
  multiplier: number,
): { stage: string; byTier: Record<SimTier, number> }[] {
  return demand.map((d) => {
    const scale = d.coupled ? multiplier : 1;
    const byTier = { ...d.byTier };
    for (const tier of SIM_TIERS) byTier[tier] = d.byTier[tier] * scale;
    return { stage: d.stage, byTier };
  });
}

interface Line {
  plan: string;
  label: string;
  count: number;
  tiers: SimTier[];
  /** Weekly tokens for the whole line; `Infinity` for a per-token plan; `null` unknown. */
  capacity: number | null;
  /** Whether `capacity` is only a floor. */
  atLeast: boolean;
  catalog: CatalogPlan | null;
}

/** The planned lines of `mix`. */
export function linesOf(catalog: Catalog, mix: readonly MixLine[]): Line[] {
  return mix.map((m) => {
    const plan = catalog.plans.find((p) => p.id === m.plan) ?? null;
    const perAccount =
      m.weeklyTokens !== undefined
        ? m.weeklyTokens
        : (plan?.weeklyTokens ?? null);
    const capacity =
      plan?.billing === "per-token"
        ? Number.POSITIVE_INFINITY
        : perAccount === null
          ? null
          : perAccount * m.count;
    return {
      plan: m.plan,
      label:
        plan !== null
          ? `${plan.vendor} ${plan.name}`
          : m.plan.startsWith("account:")
            ? `${m.plan.slice("account:".length)} (no catalog plan)`
            : m.plan,
      count: m.count,
      tiers: plan === null ? [...SIM_TIERS] : plan.tiers,
      capacity,
      atLeast:
        m.atLeast === true &&
        capacity !== null &&
        capacity !== Number.POSITIVE_INFINITY,
      catalog: plan,
    };
  });
}

function covers(line: Line, tier: SimTier): boolean {
  return tier === "unclassified" || line.tiers.includes(tier);
}

/** The order a tier's lines are drawn on: flat-rate before per-token, the narrowest first. */
function drawOrder(lines: readonly Line[]): Line[] {
  return [...lines].sort((a, b) => {
    const aToken = a.capacity === Number.POSITIVE_INFINITY ? 1 : 0;
    const bToken = b.capacity === Number.POSITIVE_INFINITY ? 1 : 0;
    return aToken - bToken || a.tiers.length - b.tiers.length;
  });
}

/** Serve `byTier` from `lines`, tier by tier; what each line served, of each tier, and each tier's result. */
export function allocate(
  lines: readonly Line[],
  byTier: Record<SimTier, number>,
): {
  tiers: TierResult[];
  used: Map<Line, number>;
  usedByTier: Map<Line, Record<SimTier, number>>;
} {
  const used = new Map<Line, number>(lines.map((l) => [l, 0]));
  const usedByTier = new Map(lines.map((l) => [l, emptyTiers()]));
  const left = (l: Line) => (l.capacity ?? 0) - (used.get(l) ?? 0);
  const tiers = SIM_TIERS.map((tier) => {
    const demand = byTier[tier];
    let rest = demand;
    const eligible = drawOrder(lines.filter((l) => covers(l, tier)));
    for (const line of eligible) {
      const take = Math.min(rest, Math.max(0, left(line)));
      used.set(line, (used.get(line) ?? 0) + take);
      (usedByTier.get(line) as Record<SimTier, number>)[tier] += take;
      rest -= take;
    }
    return { tier, demand, served: demand - rest, deficit: rest, eligible };
  });
  return {
    used,
    usedByTier,
    tiers: tiers.map(({ eligible, ...t }) => ({
      ...t,
      surplus: eligible.some((l) => l.capacity === Number.POSITIVE_INFINITY)
        ? null
        : eligible.reduce((sum, l) => sum + Math.max(0, left(l)), 0),
    })),
  };
}

function emptyTiers(): Record<SimTier, number> {
  return { frontier: 0, mid: 0, mechanical: 0, unclassified: 0 };
}

function sumTiers(
  demand: readonly { byTier: Record<SimTier, number> }[],
): Record<SimTier, number> {
  const total = emptyTiers();
  for (const d of demand)
    for (const tier of SIM_TIERS) total[tier] += d.byTier[tier];
  return total;
}

/** The deficit a tolerance treats as none: a millionth of the demand. */
function short(tiers: readonly TierResult[]): boolean {
  return tiers.some((t) => t.deficit > Math.max(1, t.demand * 1e-6));
}

/** Whether the mix runs short at `hundredths` / 100. */
function shortAt(
  demand: ReturnType<typeof weeklyDemand>,
  lines: readonly Line[],
  hundredths: number,
): boolean {
  return short(
    allocate(lines, sumTiers(demandAt(demand, hundredths / 100))).tiers,
  );
}

/** Whether the line may serve more than its figure says: unknown or only a floor, and with accounts to serve it. */
function openEnded(line: Line): boolean {
  return line.count > 0 && (line.capacity === null || line.atLeast);
}

/**
 * The lines as they would serve if each open-ended one had all it was asked
 * for. The capacity stays finite, so such a line keeps its place before the
 * per-token ones.
 */
function sizedWithoutLimit(lines: readonly Line[]): Line[] {
  return lines.map((l) =>
    openEnded(l) ? { ...l, capacity: Number.MAX_SAFE_INTEGER } : l,
  );
}

/** The largest multiplier, in whole hundredths, at which `lines` serve the demand: searched over the hundredths themselves, so it is never one below. */
export function maxSustainable(
  demand: ReturnType<typeof weeklyDemand>,
  lines: readonly Line[],
): number {
  const top = MAX_MULTIPLIER * 100;
  if (shortAt(demand, lines, 0)) return 0;
  if (!shortAt(demand, lines, top)) return MAX_MULTIPLIER;
  // Invariant: `low` is served, `high` runs short.
  let low = 0;
  let high = top;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (shortAt(demand, lines, mid)) high = mid;
    else low = mid;
  }
  return low / 100;
}

/** The tier with the most of `byTier`. */
function largest(byTier: Record<SimTier, number>): SimTier {
  return SIM_TIERS.reduce((best, t) => (byTier[t] > byTier[best] ? t : best));
}

/** What runs out first above `at`: the spent lines, the tier filling most of them, and its largest stage. */
export function bottleneck(
  demand: ReturnType<typeof weeklyDemand>,
  lines: readonly Line[],
  at: number,
): Bottleneck | null {
  const hundredths = Math.round(at * 100) + 1;
  if (hundredths > MAX_MULTIPLIER * 100) return null;
  const scaled = demandAt(demand, hundredths / 100);
  const run = allocate(lines, sumTiers(scaled));
  if (!short(run.tiers)) return null;
  const spent = lines.filter(
    (l) =>
      l.capacity !== null &&
      l.capacity !== Number.POSITIVE_INFINITY &&
      l.capacity > 0 &&
      (run.used.get(l) ?? 0) >= l.capacity * (1 - 1e-9),
  );
  const filled = emptyTiers();
  for (const line of spent)
    for (const tier of SIM_TIERS)
      filled[tier] += (run.usedByTier.get(line) as Record<SimTier, number>)[
        tier
      ];
  const tier =
    spent.length > 0
      ? largest(filled)
      : ([...run.tiers].sort((a, b) => b.deficit - a.deficit)[0]?.tier ??
        "frontier");
  const stage = [...scaled].sort((a, b) => b.byTier[tier] - a.byTier[tier])[0];
  return { pool: spent.map((l) => l.label), tier, stage: stage?.stage ?? "" };
}

/** A per-token line's monthly cost for `tokens` a week, priced at the snapshot's mix of uncached, cache and output tokens. */
function tokenCost(
  prices: TokenPrices,
  tokens: number,
  mixShare: Record<string, number>,
): number | null {
  const parts: [number | null, number][] = [
    [prices.uncached, mixShare.uncached ?? 0],
    [prices.cacheWrite, mixShare.cacheWrite ?? 0],
    [prices.cacheRead, mixShare.cacheRead ?? 0],
    [prices.output, (mixShare.output ?? 0) + (mixShare.reasoning ?? 0)],
  ];
  let perMillion = 0;
  for (const [price, share] of parts) {
    if (share === 0) continue;
    if (price === null) return null;
    perMillion += price * share;
  }
  return (perMillion * tokens * MONTH_WEEKS) / 1e6;
}

/** The snapshot's tokens as shares of the whole, by what they bill as. */
export function anatomyShares(
  snapshot: CapacitySnapshot,
): Record<string, number> {
  const sum: Record<string, number> = {
    uncached: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output: 0,
    reasoning: 0,
  };
  for (const s of snapshot.stages)
    for (const key of Object.keys(sum))
      sum[key] =
        (sum[key] ?? 0) +
        ((s.tokens as unknown as Record<string, number>)[key] ?? 0);
  const total = stageTotal(sum);
  const shares: Record<string, number> = {};
  for (const [key, value] of Object.entries(sum))
    shares[key] = total === 0 ? 0 : value / total;
  return shares;
}

function lineCost(
  line: Line,
  used: number,
  shares: Record<string, number>,
): { cost: number | null; currency: string } {
  const plan = line.catalog;
  if (plan === null) return { cost: null, currency: "" };
  if (plan.billing === "per-token")
    return plan.tokenPrices === null
      ? { cost: null, currency: "" }
      : {
          cost: tokenCost(plan.tokenPrices, used, shares),
          currency: plan.tokenPrices.currency,
        };
  return {
    cost: plan.price.amount === null ? null : plan.price.amount * line.count,
    currency: plan.price.currency,
  };
}

/** How many accounts the mix holds on each catalog plan. */
function planCounts(
  lines: readonly Line[],
): { count: number; plan: CatalogPlan }[] {
  const counts = new Map<string, { count: number; plan: CatalogPlan }>();
  for (const line of lines) {
    if (line.catalog === null) continue;
    const entry = counts.get(line.plan) ?? { count: 0, plan: line.catalog };
    entry.count += line.count;
    counts.set(line.plan, entry);
  }
  return [...counts.values()];
}

/** One plan's seat-limit warning, and its terms past their count. */
function onePlanWarnings(
  count: number,
  plan: CatalogPlan,
  persons: number,
): Warning[] {
  const name = `${plan.vendor} ${plan.name}`;
  const limit = plan.seatLimitPerPerson;
  const seat: Warning[] =
    limit !== null && count > limit * persons
      ? [
          {
            kind: "seat-limit",
            text: `${count} accounts on ${name}, which allows ${limit} per person (${persons} ${persons === 1 ? "person" : "people"}).`,
            sources: plan.price.source === null ? [] : [plan.price.source],
          },
        ]
      : [];
  const terms = plan.constraints
    .filter((c) => count > c.appliesAbove)
    .map(
      (c): Warning => ({
        kind: "constraint",
        text: `${name} (${count} accounts): ${c.text}`,
        sources: [c.source],
      }),
    );
  return [...seat, ...terms];
}

function planWarnings(lines: readonly Line[], persons: number): Warning[] {
  return planCounts(lines).flatMap(({ count, plan }) =>
    onePlanWarnings(count, plan, persons),
  );
}

/** The share of `t`'s capacity each one-account line holds past `SPOF_SHARE_PCT`, as warnings. */
function tierSpof(t: TierResult, lines: readonly Line[]): Warning[] {
  const eligible = lines.filter((l) => covers(l, t.tier) && l.count > 0);
  if (eligible.some((l) => l.capacity === Number.POSITIVE_INFINITY)) return [];
  const total = eligible.reduce((sum, l) => sum + (l.capacity ?? 0), 0);
  const shareOf = (line: Line) => {
    if (eligible.length === 1) return 100;
    return total === 0 ? 0 : (100 * (line.capacity ?? 0)) / total;
  };
  return eligible
    .filter((line) => line.count === 1 && shareOf(line) > SPOF_SHARE_PCT)
    .map((line) => ({
      kind: "spof",
      text: `One account (${line.label}) holds ${Math.round(shareOf(line))}% of the capacity for the ${t.tier} tier: when it is walled or signed out, most of that work stops.`,
      sources: [],
    }));
}

/**
 * A tier one account holds up: the only line that covers it is one
 * account, or one account has more than `SPOF_SHARE_PCT` of the capacity
 * that covers it. A tier a per-token line also covers has no such account.
 */
function spofWarnings(
  tiers: readonly TierResult[],
  lines: readonly Line[],
): Warning[] {
  return tiers
    .filter((t) => t.demand > 0 && t.tier !== "unclassified")
    .flatMap((t) => tierSpof(t, lines));
}

function trapWarnings(
  catalog: Catalog,
  lines: readonly Line[],
  models: readonly string[],
): Warning[] {
  const warnings: Warning[] = [];
  const plans = new Set(lines.map((l) => l.plan));
  for (const trap of catalog.traps) {
    if (!trap.plans.some((p) => plans.has(p))) continue;
    let pattern: RegExp;
    try {
      pattern = new RegExp(trap.model, "i");
    } catch {
      warnings.push({
        kind: "unknown",
        text: `The catalog's trap ${trap.id} has a model pattern this page cannot read, so whether it applies is unknown.`,
        sources: trap.sources,
      });
      continue;
    }
    const hit = models.find((m) => pattern.test(m));
    if (hit === undefined && models.length > 0) continue;
    warnings.push({ kind: "trap", text: trap.text, sources: trap.sources });
  }
  return warnings;
}

/** The scenario's monthly cost, in the budget's currency, and what it could not price. */
function costs(
  results: readonly LineResult[],
  scenario: Scenario,
): { total: number | null; warnings: Warning[] } {
  let total = 0;
  const unknown: string[] = [];
  for (const r of results) {
    if (r.monthlyCost === null || r.currency !== scenario.budgetCurrency)
      unknown.push(r.label);
    else total += r.monthlyCost;
  }
  const warnings: Warning[] = [];
  if (unknown.length > 0)
    warnings.push({
      kind: "unknown",
      text: `Not priced in ${scenario.budgetCurrency}: ${unknown.join(", ")}. The monthly cost leaves them out.`,
      sources: [],
    });
  if (scenario.budget !== null && total > scenario.budget)
    warnings.push({
      kind: "budget",
      text: `The mix costs ${total.toFixed(2)} ${scenario.budgetCurrency} a month, over the budget of ${scenario.budget.toFixed(2)}.`,
      sources: [],
    });
  return { total: unknown.length > 0 ? null : total, warnings };
}

/** The scenario's result: tiers served, the sustainable multiplier, the bottleneck, the cost and the warnings. */
export function simulate(
  snapshot: CapacitySnapshot,
  catalog: Catalog,
  scenario: Scenario,
): SimResult {
  const demand = weeklyDemand(snapshot);
  const lines = linesOf(catalog, scenario.mix);
  const byTier = sumTiers(demandAt(demand, scenario.devMultiplier));
  const { tiers, used } = allocate(lines, byTier);
  const shares = anatomyShares(snapshot);
  const lineResults: LineResult[] = lines.map((l) => {
    const cost = lineCost(l, used.get(l) ?? 0, shares);
    return {
      plan: l.plan,
      label: l.label,
      count: l.count,
      capacity: l.capacity === Number.POSITIVE_INFINITY ? null : l.capacity,
      used: used.get(l) ?? 0,
      monthlyCost: cost.cost,
      currency: cost.currency,
    };
  });
  const max = maxSustainable(demand, lines);
  const models = [
    ...new Set(snapshot.stages.flatMap((s) => s.models.map((m) => m.model))),
  ];
  const cost = costs(lineResults, scenario);
  const unknownCapacity = lines.filter((l) => l.capacity === null);
  const floors = lines.filter((l) => l.count > 0 && l.atLeast);
  const unbounded = lines.filter(openEnded);
  const unlimited = sizedWithoutLimit(lines);
  const open = allocate(unlimited, byTier).tiers;
  const gaps = snapshotGaps(snapshot);
  const warnings = [
    ...cost.warnings,
    ...planWarnings(lines, scenario.persons),
    ...spofWarnings(tiers, lines),
    ...trapWarnings(catalog, lines, models),
  ];
  if (unknownCapacity.length > 0)
    warnings.push({
      kind: "unknown",
      text: `Weekly tokens unknown for ${unknownCapacity.map((l) => l.label).join(", ")}: they serve nothing here until a number is entered.`,
      sources: [],
    });
  if (floors.length > 0)
    warnings.push({
      kind: "unknown",
      text: `Weekly tokens of ${floors.map((l) => l.label).join(", ")} are at least what is shown: part of that account's spend could not be counted.`,
      sources: [],
    });
  return {
    multiplier: scenario.devMultiplier,
    tiers,
    lines: lineResults,
    maxSustainable: max,
    bottleneck: bottleneck(demand, lines, max),
    unsized:
      maxSustainable(demand, unlimited) > max
        ? unbounded.map((l) => l.label)
        : [],
    roomTiers: SIM_TIERS.filter((t) => unbounded.some((l) => covers(l, t))),
    openTiers: tiers
      .filter((t, i) => t.deficit > (open[i]?.deficit ?? t.deficit))
      .map((t) => t.tier),
    monthlyCost: cost.total,
    warnings,
    gaps,
    complete:
      gaps.length === 0 &&
      unbounded.length === 0 &&
      lineResults.every((r) => r.monthlyCost !== null),
  };
}

/** What the report says it could not read, each as a sentence; none when it read whole. */
export function snapshotGaps(snapshot: CapacitySnapshot): string[] {
  const gaps: string[] = [];
  const u = snapshot.unread;
  const unread: [number, string][] = [
    [u.receipts, "tick receipts"],
    [u.launchRecords, "launch records"],
    [u.startupRows, "account startup rows"],
    [u.sessionFiles, "session files or directories"],
    [
      snapshot.reviewSources.reduce((n, r) => n + r.rowsLeftOut, 0),
      "review rows",
    ],
    [
      snapshot.stages.reduce((n, s) => n + s.launchesWithoutUsage, 0),
      "launches whose sessions",
    ],
  ];
  for (const [n, what] of unread)
    if (n > 0) gaps.push(`${n} ${what} did not read and are left out.`);
  for (const a of snapshot.accounts)
    if (a.telemetryGap !== null)
      gaps.push(
        `The tokens of ${a.name} were not read whole (${a.telemetryGap}).`,
      );
  return gaps;
}

/**
 * The weekly tokens an account's plan serves, estimated from its quota
 * reading: the tokens it spent since its weekly window opened, over the
 * share of the window that spend used. `null` when the report could not
 * measure that spend (a stale reading, a window that opened before the
 * report's data) or the share is under `MIN_USED_PCT`, too little to
 * divide by.
 */
export function estimatedWeeklyTokens(
  account: CapacitySnapshot["accounts"][number],
): number | null {
  const spent = account.quota.spentInWindow;
  if (spent === null) return null;
  const window = account.quota.reading?.windows.find(
    (w) => w.name === spent.window,
  );
  if (window === undefined || window.usedPercent < MIN_USED_PCT) return null;
  // A share used with nothing spent here was spent elsewhere: no figure of zero.
  if (spent.tokens === 0) return null;
  return Math.round(spent.tokens / (window.usedPercent / 100));
}

/** The mix the page starts from: each account on its catalog plan, or a line of its own. */
export function startingMix(
  snapshot: CapacitySnapshot,
  catalog: Catalog,
): MixLine[] {
  const mix: MixLine[] = [];
  for (const account of snapshot.accounts) {
    const plan = catalog.accounts[account.name];
    const known = catalog.plans.find((p) => p.id === plan);
    const line: MixLine = {
      plan: known === undefined ? `account:${account.name}` : known.id,
      count: 1,
    };
    // An estimate stands in only where neither the catalog nor the user gave weekly tokens.
    if (known === undefined || known.weeklyTokens === null) {
      line.weeklyTokens = estimatedWeeklyTokens(account);
      if (
        line.weeklyTokens !== null &&
        account.quota.spentInWindow?.complete === false
      )
        line.atLeast = true;
    }
    mix.push(line);
  }
  return mix;
}
