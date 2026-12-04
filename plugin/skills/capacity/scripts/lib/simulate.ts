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
 *   by the lines that cover it, flat-rate lines before per-token ones,
 *   moving an earlier tier's work to another line it fits where that makes
 *   room; what no line can serve is the tier's deficit. Work is assumed to
 *   move between the models of a tier. A line with no accounts serves,
 *   costs and warns of nothing.
 * - **Guardrails.** The monthly cost against a budget, a plan's per-person
 *   seat limit and the constraints its vendor states, one account carrying
 *   most of a tier, and the traps the catalog names for a model on a plan.
 */
import type { CapacitySnapshot } from "../../../../shared/capacity/snapshot.ts";
import type {
  Bottleneck,
  Catalog,
  CatalogPlan,
  LineResult,
  MixLine,
  Scenario,
  SimResult,
  TierResult,
  TokenPrices,
  Warning,
} from "./simulate-types.ts";

export type * from "./simulate-types.ts";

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
  return (
    line.count > 0 && (tier === "unclassified" || line.tiers.includes(tier))
  );
}

const isPerToken = (l: Line) => l.capacity === Number.POSITIVE_INFINITY;

/** The order a tier's lines are drawn on: flat-rate before per-token, the narrowest first, then by plan, whatever order the mix lists them in. */
function drawOrder(lines: readonly Line[]): Line[] {
  return [...lines].sort(
    (a, b) =>
      Number(isPerToken(a)) - Number(isPerToken(b)) ||
      a.tiers.length - b.tiers.length ||
      a.plan.localeCompare(b.plan) ||
      (a.capacity ?? 0) - (b.capacity ?? 0),
  );
}

/** Tokens too few to move. */
const NONE = 1e-3;

interface Flow {
  used: Map<Line, number>;
  usedByTier: Map<Line, Record<SimTier, number>>;
}

const freeOn = (flow: Flow, l: Line) =>
  (l.capacity ?? 0) - (flow.used.get(l) ?? 0);
const onTier = (flow: Flow, l: Line, t: SimTier) =>
  (flow.usedByTier.get(l) as Record<SimTier, number>)[t];

/** How a tier was reached: the work it can move off `line` for `from` to take. */
type Step = { from: SimTier; line: Line };

/**
 * The shortest way to serve more of `tier`: a line with room, reached
 * directly or by moving other tiers' work along; `null` when there is none.
 */
function pathTo(flow: Flow, lines: readonly Line[], tier: SimTier) {
  const parents = new Map<SimTier, Step>();
  const queue: SimTier[] = [tier];
  for (const from of queue)
    for (const line of lines.filter((l) => covers(l, from))) {
      if (freeOn(flow, line) > NONE) return { parents, last: from, line };
      for (const next of SIM_TIERS)
        if (!queue.includes(next) && onTier(flow, line, next) > NONE) {
          parents.set(next, { from, line });
          queue.push(next);
        }
    }
  return null;
}

/** Serve up to `want` more of `tier` along one path; what it served. */
function augment(
  flow: Flow,
  lines: readonly Line[],
  tier: SimTier,
  want: number,
): number {
  const path = pathTo(flow, lines, tier);
  if (path === null) return 0;
  const steps: { to: SimTier; step: Step }[] = [];
  for (let at = path.last; at !== tier; ) {
    const step = path.parents.get(at) as Step;
    steps.push({ to: at, step });
    at = step.from;
  }
  const amount = Math.min(
    want,
    freeOn(flow, path.line),
    ...steps.map(({ to, step }) => onTier(flow, step.line, to)),
  );
  const move = (line: Line, t: SimTier, by: number) => {
    (flow.usedByTier.get(line) as Record<SimTier, number>)[t] += by;
    flow.used.set(line, (flow.used.get(line) ?? 0) + by);
  };
  move(path.line, path.last, amount);
  for (const { to, step } of steps) {
    move(step.line, to, -amount);
    move(step.line, step.from, amount);
  }
  return amount;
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
  const ordered = drawOrder(lines);
  const flow: Flow = {
    used: new Map(lines.map((l) => [l, 0])),
    usedByTier: new Map(lines.map((l) => [l, emptyTiers()])),
  };
  const rest = { ...byTier };
  // Every tier takes what the flat-rate lines can give before any is paid by the token.
  for (const open of [ordered.filter((l) => !isPerToken(l)), ordered])
    for (const tier of SIM_TIERS)
      while (rest[tier] > NONE) {
        const served = augment(flow, open, tier, rest[tier]);
        if (served <= 0) break;
        rest[tier] -= served;
      }
  return {
    ...flow,
    tiers: SIM_TIERS.map((tier) => {
      const eligible = lines.filter((l) => covers(l, tier));
      const deficit = rest[tier] > NONE ? rest[tier] : 0;
      return {
        tier,
        demand: byTier[tier],
        served: byTier[tier] - deficit,
        deficit,
        surplus: eligible.some(isPerToken)
          ? null
          : eligible.reduce((sum, l) => sum + Math.max(0, freeOn(flow, l)), 0),
      };
    }),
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

/** Whether the tier's deficit is more than the tolerance treats as none: a millionth of the demand. */
function runsShort(t: TierResult): boolean {
  return t.deficit > Math.max(1, t.demand * 1e-6);
}

function short(tiers: readonly TierResult[]): boolean {
  return tiers.some(runsShort);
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

/**
 * The lines that hold back the short tiers: those that cover one, and those
 * that cover work moved onto such a line. A line that serves none of them is
 * not among them, however full.
 */
function competing(
  lines: readonly Line[],
  usedByTier: Map<Line, Record<SimTier, number>>,
  from: readonly SimTier[],
): Set<Line> {
  const tiers = [...from];
  const found = new Set<Line>();
  for (const tier of tiers)
    for (const line of lines.filter((l) => covers(l, tier))) {
      found.add(line);
      const filled = usedByTier.get(line) as Record<SimTier, number>;
      for (const t of SIM_TIERS)
        if (filled[t] > NONE && !tiers.includes(t)) tiers.push(t);
    }
  return found;
}

/** What runs out first above `at`: the spent lines the short tiers compete for, the tier filling most of them, and its largest stage. */
export function bottleneck(
  demand: ReturnType<typeof weeklyDemand>,
  lines: readonly Line[],
  at: number,
): Bottleneck | null {
  const hundredths = Math.round(at * 100) + 1;
  if (hundredths > MAX_MULTIPLIER * 100) return null;
  const scaled = demandAt(demand, hundredths / 100);
  const run = allocate(lines, sumTiers(scaled));
  const shortTiers = run.tiers.filter(runsShort);
  if (shortTiers.length === 0) return null;
  const held = competing(
    lines,
    run.usedByTier,
    shortTiers.map((t) => t.tier),
  );
  const spent = lines.filter(
    (l) =>
      held.has(l) && l.capacity !== null && !isPerToken(l) && l.capacity > 0,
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
      : ([...shortTiers].sort((a, b) => b.deficit - a.deficit)[0]
          ?.tier as SimTier);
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
  if (line.count === 0) return { cost: 0, currency: "" };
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

/** One plan's seat-limit warning. */
function seatWarnings(
  count: number,
  plan: CatalogPlan,
  persons: number,
): Warning[] {
  const limit = plan.seatLimitPerPerson;
  if (limit === null || count <= limit * persons) return [];
  return [
    {
      kind: "seat-limit",
      text: `${count} accounts on ${plan.vendor} ${plan.name}, which allows ${limit} per person (${persons} ${persons === 1 ? "person" : "people"}).`,
      sources: plan.price.source === null ? [] : [plan.price.source],
    },
  ];
}

/** A term several plans carry, as one: it counts the accounts of all of them. */
function termWarnings(counts: ReturnType<typeof planCounts>): Warning[] {
  const terms = new Map<
    string,
    { names: string[]; count: number; term: CatalogPlan["constraints"][number] }
  >();
  for (const { count, plan } of counts)
    for (const term of count > 0 ? plan.constraints : []) {
      const key = `${plan.vendor}\u0000${term.text}\u0000${term.source.url}`;
      const entry = terms.get(key) ?? { names: [], count: 0, term };
      entry.names.push(`${plan.vendor} ${plan.name}`);
      entry.count += count;
      terms.set(key, entry);
    }
  return [...terms.values()]
    .filter(({ count, term }) => count > term.appliesAbove)
    .map(({ names, count, term }) => ({
      kind: "constraint",
      text: `${names.join(", ")} (${count} accounts): ${term.text}`,
      sources: [term.source],
    }));
}

function planWarnings(lines: readonly Line[], persons: number): Warning[] {
  const counts = planCounts(lines);
  return [
    ...counts.flatMap(({ count, plan }) => seatWarnings(count, plan, persons)),
    ...termWarnings(counts),
  ];
}

/** The one account that covers a tier, when no other does. */
function soleWarning(tier: SimTier, line: Line): Warning[] {
  // With no capacity it serves nothing, so losing it stops nothing.
  if (line.count !== 1 || line.capacity === 0) return [];
  const unknown =
    line.capacity === null ? " (its weekly tokens are unknown)" : "";
  return [
    {
      kind: "spof",
      text: `One account (${line.label}) is the only one that covers the ${tier} tier${unknown}: when it is walled or signed out, that work stops.`,
      sources: [],
    },
  ];
}

/** The share of `t`'s capacity each one-account line holds past `SPOF_SHARE_PCT`, as warnings. */
function tierSpof(t: TierResult, lines: readonly Line[]): Warning[] {
  const eligible = lines.filter((l) => covers(l, t.tier));
  if (eligible.some(isPerToken)) return [];
  if (eligible.length === 1) return soleWarning(t.tier, eligible[0] as Line);
  const total = eligible.reduce((sum, l) => sum + (l.capacity ?? 0), 0);
  if (total === 0) return [];
  const uncertain = eligible.some((l) => l.capacity === null || l.atLeast)
    ? " known here (some is unknown or only a floor)"
    : "";
  return eligible.flatMap((line) => {
    const share = (100 * (line.capacity ?? 0)) / total;
    return line.count === 1 && share > SPOF_SHARE_PCT
      ? [
          {
            kind: "spof" as const,
            text: `One account (${line.label}) holds ${Math.round(share)}% of the capacity${uncertain} for the ${t.tier} tier: when it is walled or signed out, most of that work stops.`,
            sources: [],
          },
        ]
      : [];
  });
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
  const plans = new Set(lines.filter((l) => l.count > 0).map((l) => l.plan));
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
    if (models.some((m) => pattern.test(m)))
      warnings.push({ kind: "trap", text: trap.text, sources: trap.sources });
    else if (models.length === 0)
      warnings.push({
        kind: "unknown",
        text: `No model was read, so whether the catalog's trap ${trap.id} applies is unknown.`,
        sources: trap.sources,
      });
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
  for (const r of results.filter((x) => x.count > 0)) {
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

/** What the figures take for granted about the lines that served work. */
function assumptions(
  lines: readonly Line[],
  usedByTier: Map<Line, Record<SimTier, number>>,
): Warning[] {
  const warnings: Warning[] = [];
  const serving = (test: (filled: Record<SimTier, number>) => boolean) =>
    lines
      .filter((l) => test(usedByTier.get(l) as Record<SimTier, number>))
      .map((l) => l.label);
  const unclassified = serving((f) => f.unclassified > NONE);
  if (unclassified.length > 0)
    warnings.push({
      kind: "assumption",
      text: `Work of models outside Jig's families is assumed to move to ${unclassified.join(", ")}: plans are not matched to those models.`,
      sources: [],
    });
  const paid = lines
    .filter(
      (l) => isPerToken(l) && SIM_TIERS.some((t) => onLine(usedByTier, l, t)),
    )
    .map((l) => l.label);
  if (paid.length > 0)
    warnings.push({
      kind: "assumption",
      text: `The cost of ${paid.join(", ")} is an approximation: it prices their tokens at the whole report's mix of uncached, cached and output tokens, not at the mix of the work they serve.`,
      sources: [],
    });
  return warnings;
}

function onLine(
  usedByTier: Map<Line, Record<SimTier, number>>,
  line: Line,
  tier: SimTier,
): boolean {
  return (usedByTier.get(line) as Record<SimTier, number>)[tier] > NONE;
}

/** The headline's sustainable multiplier, as far as the inputs allow it to be said. */
export function multiplierText(
  r: Pick<SimResult, "maxSustainable" | "unsized" | "usagePartial">,
): string {
  const top = r.maxSustainable >= MAX_MULTIPLIER;
  const figure = top
    ? `≥ ${MAX_MULTIPLIER}×`
    : `${r.maxSustainable.toFixed(2)}×`;
  // Missing usage lowers the figure and unknown capacity raises it.
  if (r.usagePartial)
    return r.unsized.length > 0 || top ? "unknown" : `at most ${figure}`;
  if (r.unsized.length === 0) return figure;
  return r.maxSustainable > 0 ? `at least ${figure}` : "unknown";
}

/** The headline's bottleneck. */
export function bottleneckText(
  r: Pick<SimResult, "bottleneck" | "unsized" | "usagePartial">,
): string {
  if (r.unsized.length > 0)
    return `unknown until the whole weekly tokens are known for ${r.unsized.join(", ")}`;
  const b = r.bottleneck;
  if (b === null)
    return r.usagePartial
      ? "unknown: some usage was not read"
      : `none up to ${MAX_MULTIPLIER}×`;
  const text =
    b.pool.length === 0
      ? `no plan covers the ${b.tier} tier (most from ${b.stage})`
      : `${b.pool.join(", ")} run out, filled mostly by ${b.tier} work, most from ${b.stage}`;
  return r.usagePartial
    ? `${text} (from the usage read; the rest may change it)`
    : text;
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
  const { tiers, used, usedByTier } = allocate(lines, byTier);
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
  const unknownCapacity = lines.filter(
    (l) => l.count > 0 && l.capacity === null,
  );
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
    ...assumptions(lines, usedByTier),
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
      text: `Weekly tokens of ${floors.map((l) => l.label).join(", ")} are at least what is shown: an estimate counts only this host's sessions that read.`,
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
    usagePartial: usageGaps(snapshot).length > 0,
    complete:
      gaps.length === 0 &&
      unbounded.length === 0 &&
      lineResults.every((r) => r.monthlyCost !== null),
  };
}

/** What the report could not read of the usage itself, each as a sentence: the demand leaves it out. */
function usageGaps(snapshot: CapacitySnapshot): string[] {
  const u = snapshot.unread;
  const gaps = counted([
    [u.launchRecords, "launch records"],
    [u.sessionFiles, "session files or directories"],
    [
      snapshot.reviewSources.reduce((n, r) => n + r.rowsLeftOut, 0),
      "review rows",
    ],
    [
      snapshot.stages.reduce((n, s) => n + s.launchesWithoutUsage, 0),
      "launches whose sessions",
    ],
  ]);
  for (const a of snapshot.accounts)
    if (a.telemetryGap !== null)
      gaps.push(
        `The tokens of ${a.name} were not read whole (${a.telemetryGap}).`,
      );
  return gaps;
}

function counted(unread: readonly [number, string][]): string[] {
  return unread
    .filter(([n]) => n > 0)
    .map(([n, what]) => `${n} ${what} did not read and are left out.`);
}

/** What the report says it could not read, each as a sentence; none when it read whole. */
export function snapshotGaps(snapshot: CapacitySnapshot): string[] {
  return [
    ...counted([
      [snapshot.unread.receipts, "tick receipts"],
      [snapshot.unread.startupRows, "account startup rows"],
    ]),
    ...usageGaps(snapshot),
  ];
}

/**
 * The weekly tokens an account's plan serves, estimated from its quota
 * reading: the tokens it spent since its weekly window opened, over the
 * share of the window that spend used. `null` when the report could not
 * measure that spend (a stale reading, a window that opened before the
 * report's data) or the share is under `MIN_USED_PCT`, too little to
 * divide by. The share covers the account's use everywhere and the spend
 * only what this host read, so the estimate is a floor.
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
    const plan = Object.hasOwn(catalog.accounts, account.name)
      ? catalog.accounts[account.name]
      : undefined;
    const known = catalog.plans.find((p) => p.id === plan);
    const line: MixLine = {
      plan: known === undefined ? `account:${account.name}` : known.id,
      count: 1,
    };
    // An estimate stands in only where neither the catalog nor the user gave weekly tokens.
    if (known === undefined || known.weeklyTokens === null) {
      line.weeklyTokens = estimatedWeeklyTokens(account);
      if (line.weeklyTokens !== null) line.atLeast = true;
    }
    mix.push(line);
  }
  return mix;
}
