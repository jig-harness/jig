/**
 * The study: follow each merged change's added non-blank lines forward along
 * first-parent history, classify each outcome apart, and report shares of
 * changes with denominators, two bounds and coverage. Candidate repairs are
 * leads, never verdicts.
 */
import {
  type AttributeKey,
  ATTRIBUTE_KEYS,
  type Attributes,
  type Change,
  type History,
  normalizeTarget,
} from "./model.ts";
import { pathMatcher } from "./paths.ts";
import type { Protocol } from "./protocol.ts";
import { type TracedChange, traceHistory } from "./provenance.ts";

export const DAY = 86_400_000;

export const OUTCOMES = [
  { id: "stated-revert", label: "stated revert", candidate: false },
  { id: "stated-repair", label: "stated repair", candidate: false },
  {
    id: "candidate-type",
    label: "candidate repair (declared commit type)",
    candidate: true,
  },
  {
    id: "candidate-fallback",
    label: "candidate repair (title or label fallback)",
    candidate: true,
  },
  {
    id: "planned-follow-up",
    label: "planned follow-up (expected work, not a repair)",
    candidate: false,
  },
  { id: "any-revision", label: "any later revision", candidate: false },
] as const;

export type OutcomeId = (typeof OUTCOMES)[number]["id"];
export const OUTCOME_IDS: readonly OutcomeId[] = OUTCOMES.map((o) => o.id);

export type Band = "small" | "medium" | "large" | "unknown" | "all";
export const BANDS: readonly Band[] = ["small", "medium", "large", "unknown"];

type OutcomeState =
  | "closed-over"
  | "closed-under"
  | "closed-unknown"
  | "open-over"
  | "open-pending";

export interface Rate {
  over: number;
  under: number;
  open: number;
  unknown: number;
  den: number;
  low: number;
  high: number;
  coverage: number;
}

interface StatusCounts {
  closedOver: number;
  closedUnder: number;
  closedUnknown: number;
  openOver: number;
  openPending: number;
}

export interface Pair {
  baseId: string;
  baseCommit: string;
  laterId: string;
  laterCommit: string;
  matched: number;
  laterTotal: number;
  share: number;
  days: number;
  commitType: string | undefined;
  classification: "type" | "fallback";
  baseBand: Band;
  group: "flagged" | "loosely-flagged" | "unflagged";
}

export interface BandRates {
  band: Band;
  den: number;
  rates: Record<OutcomeId, Rate>;
  revisionMedianShare: number | null;
  revisionSharesCollected: number;
  revisionSharesEligible: number;
  revisionShareCoverage: number;
}

export interface AttributeComparison {
  attribute: AttributeKey;
  value: string;
  /** True when the attribute was absent from evidence (distinct from literal `"unknown"`). */
  missing: boolean;
  band: Band;
  den: number;
  rates: Record<OutcomeId, Rate>;
}

export interface Reading {
  windowDays: number;
  bands: BandRates[];
  overall: BandRates;
  attributes: AttributeComparison[];
  pairs: Pair[];
}

export interface UnmatchedStatement {
  change: string;
  target: string;
  reason?: "not-found" | "ambiguous";
}

export interface Unmatched {
  reverts: UnmatchedStatement[];
  repairs: UnmatchedStatement[];
  plannedFollowUps: UnmatchedStatement[];
}

export interface Analysis {
  readings: Reading[];
  unmatched: Unmatched;
  changes: number;
}

interface PreparedChange {
  change: Change;
  order: number;
  band: Band;
  linesKnown: boolean;
  totalAdded: number;
  totalChanged: number;
  noRevision: boolean;
  mechanical: boolean;
  repairType: "type" | "fallback" | null;
  reverts?: number | undefined;
  repairs?: number | undefined;
  plannedFollowUp?: number | undefined;
}

interface ClassifierRules {
  mechanicalTypes: Set<string>;
  mechPatterns: RegExp[];
  repairTypes: Set<string>;
  repairPatterns: RegExp[];
  repairLabels: Set<string>;
}

interface ReadingContext {
  prepared: readonly PreparedChange[];
  cohort: readonly PreparedChange[];
  protocol: Protocol;
  windowDays: number;
  cut: number;
  touchesByBase: Map<number, { laterOrder: number; matched: number }[]>;
  missingLines: readonly PreparedChange[];
  revertsTo: Map<number, PreparedChange[]>;
  repairsTo: Map<number, PreparedChange[]>;
  plannedTo: Map<number, PreparedChange[]>;
  candidateEligible: readonly PreparedChange[];
  candidateEligibleOrders: Set<number>;
}

interface BaseScore {
  statuses: Record<OutcomeId, OutcomeState>;
  revisionShareEligible: boolean;
  revisionShare: number | null;
  pairs: Pair[];
}

function buildRules(protocol: Protocol): ClassifierRules {
  return {
    mechanicalTypes: new Set(
      protocol.mechanical.commitTypes.map((x) => x.toLowerCase()),
    ),
    mechPatterns: protocol.mechanical.titlePatterns.map(
      (x) => new RegExp(x, "i"),
    ),
    repairTypes: new Set(protocol.repairTypes.map((x) => x.toLowerCase())),
    repairPatterns: protocol.repairTitlePatterns.map((x) => new RegExp(x, "i")),
    repairLabels: new Set(protocol.repairLabels.map((x) => x.toLowerCase())),
  };
}

function isMechanicalChange(change: Change, rules: ClassifierRules): boolean {
  const type = change.commitType?.toLowerCase();
  if (change.mechanical === true) return true;
  if (type !== undefined && rules.mechanicalTypes.has(type)) return true;
  return rules.mechPatterns.some((re) => re.test(change.subject));
}

function classifyRepairType(
  change: Change,
  rules: ClassifierRules,
): "type" | "fallback" | null {
  if (change.commitType !== undefined) {
    return rules.repairTypes.has(change.commitType.toLowerCase())
      ? "type"
      : null;
  }
  const titleHit = rules.repairPatterns.some((re) => re.test(change.subject));
  const labelHit = (change.labels ?? []).some((label) =>
    rules.repairLabels.has(label.toLowerCase()),
  );
  return titleHit || labelHit ? "fallback" : null;
}

function bandFor(lines: number, p: Protocol): Band {
  if (lines <= p.sizeBands.smallMaxLines) return "small";
  if (lines <= p.sizeBands.mediumMaxLines) return "medium";
  return "large";
}

function buildTargetResolver(prepared: readonly PreparedChange[]) {
  const byId = new Map<string, number[]>();
  const shas: { sha: string; order: number }[] = [];
  for (const entry of prepared) {
    const list = byId.get(entry.change.id) ?? [];
    list.push(entry.order);
    byId.set(entry.change.id, list);
    shas.push({
      sha: entry.change.mergeCommit.toLowerCase(),
      order: entry.order,
    });
    for (const sha of entry.change.commits ?? [])
      shas.push({ sha: sha.toLowerCase(), order: entry.order });
  }
  return (
    raw: string,
  ): { order?: number; reason?: "not-found" | "ambiguous" } => {
    const normalized = normalizeTarget(raw);
    const idHits = byId.get(normalized);
    if (idHits !== undefined) {
      return idHits.length === 1
        ? { order: idHits[0] as number }
        : { reason: "ambiguous" };
    }
    const text = raw.trim().toLowerCase();
    if (!/^[0-9a-f]{7,64}$/.test(text)) return { reason: "not-found" };
    const matchedOrders = new Set<number>();
    for (const item of shas)
      if (item.sha.startsWith(text)) matchedOrders.add(item.order);
    if (matchedOrders.size === 1)
      return { order: [...matchedOrders][0] as number };
    return { reason: matchedOrders.size > 1 ? "ambiguous" : "not-found" };
  };
}

function resolveStatements(prepared: readonly PreparedChange[]): Unmatched {
  const resolveTarget = buildTargetResolver(prepared);
  const unmatched: Unmatched = {
    reverts: [],
    repairs: [],
    plannedFollowUps: [],
  };
  const assign = (
    raw: string | undefined,
    change: Change,
    bucket: UnmatchedStatement[],
  ): number | undefined => {
    if (raw === undefined) return undefined;
    const hit = resolveTarget(raw);
    if (hit.order !== undefined) return hit.order;
    if (!change.replayOnly)
      bucket.push({
        change: change.id,
        target: raw,
        reason: hit.reason ?? "not-found",
      });
    return undefined;
  };
  for (const entry of prepared) {
    entry.reverts = assign(
      entry.change.reverts,
      entry.change,
      unmatched.reverts,
    );
    entry.repairs = assign(
      entry.change.repairs,
      entry.change,
      unmatched.repairs,
    );
    entry.plannedFollowUp = assign(
      entry.change.plannedFollowUp,
      entry.change,
      unmatched.plannedFollowUps,
    );
  }
  return unmatched;
}

function prepare(
  history: History,
  protocol: Protocol,
): {
  prepared: PreparedChange[];
  traced: TracedChange[];
} {
  const isExcluded = pathMatcher(
    [...protocol.leftOutPaths, ...(history.declaredLeftOutPaths ?? [])],
    history.declaredLeftOutExactPaths ?? [],
  );
  const rules = buildRules(protocol);
  const mechanicalFlags = history.changes.map((c) =>
    isMechanicalChange(c, rules),
  );
  const traced = traceHistory(history.changes, isExcluded, mechanicalFlags);
  const prepared = history.changes.map((change, order): PreparedChange => {
    const trace = traced[order] as TracedChange;
    const mechanical = mechanicalFlags[order] as boolean;
    const repairType = classifyRepairType(change, rules);
    if (!trace.linesKnown) {
      return {
        change,
        order,
        band: "unknown",
        linesKnown: false,
        totalAdded: 0,
        totalChanged: 0,
        noRevision: false,
        mechanical,
        repairType,
      };
    }
    const noRevision = trace.totalChanged === 0 || mechanical;
    return {
      change,
      order,
      band: bandFor(trace.totalChanged, protocol),
      linesKnown: true,
      totalAdded: noRevision ? 0 : trace.totalAdded,
      totalChanged: trace.totalChanged,
      noRevision,
      mechanical,
      repairType,
    };
  });
  return { prepared, traced };
}

/**
 * A causal successor on first-parent history (`b.order > a.order`) is in `a`'s
 * follow-up window when its timestamp does not pass the window's end. Clock
 * skew where `b.mergedAt < a.mergedAt` stays in-window with 0 elapsed days.
 */
function inWindow(
  a: PreparedChange,
  b: PreparedChange,
  windowDays: number,
): boolean {
  return (
    b.order > a.order &&
    b.change.mergedAt <= a.change.mergedAt + windowDays * DAY
  );
}

function elapsedDays(a: PreparedChange, b: PreparedChange): number {
  return Math.max(0, (b.change.mergedAt - a.change.mergedAt) / DAY);
}

function attributeEntry(
  attributes: Attributes | undefined,
  key: AttributeKey,
): { value: string; missing: boolean } {
  const raw = attributes?.[key];
  if (raw === undefined) return { value: "unknown", missing: true };
  if (typeof raw === "boolean")
    return { value: raw ? "yes" : "no", missing: false };
  return { value: String(raw), missing: false };
}

function emptyCounts(): StatusCounts {
  return {
    closedOver: 0,
    closedUnder: 0,
    closedUnknown: 0,
    openOver: 0,
    openPending: 0,
  };
}

function emptyOutcomeCounts(): Record<OutcomeId, StatusCounts> {
  return Object.fromEntries(
    OUTCOME_IDS.map((id) => [id, emptyCounts()]),
  ) as Record<OutcomeId, StatusCounts>;
}

function bumpState(counts: StatusCounts, state: OutcomeState): void {
  if (state === "closed-over") counts.closedOver++;
  else if (state === "closed-under") counts.closedUnder++;
  else if (state === "closed-unknown") counts.closedUnknown++;
  else if (state === "open-over") counts.openOver++;
  else counts.openPending++;
}

function addStatuses(
  counts: Record<OutcomeId, StatusCounts>,
  statuses: Record<OutcomeId, OutcomeState>,
): void {
  for (const id of OUTCOME_IDS) bumpState(counts[id], statuses[id]);
}

function rateOf(counts: StatusCounts): Rate {
  const den =
    counts.closedOver +
    counts.closedUnder +
    counts.closedUnknown +
    counts.openOver +
    counts.openPending;
  const over = counts.closedOver + counts.openOver;
  const open = counts.openOver + counts.openPending;
  const under = counts.closedUnder;
  const unknown = counts.closedUnknown;
  if (den === 0)
    return { over, under, open, unknown, den, low: 0, high: 0, coverage: 0 };
  const closedKnown = counts.closedOver + counts.closedUnder;
  return {
    over,
    under,
    open,
    unknown,
    den,
    low: over / den,
    high: (counts.closedOver + open + unknown) / den,
    coverage: closedKnown / den,
  };
}

function ratesOf(
  counts: Record<OutcomeId, StatusCounts>,
): Record<OutcomeId, Rate> {
  return Object.fromEntries(
    OUTCOME_IDS.map((id) => [id, rateOf(counts[id])]),
  ) as Record<OutcomeId, Rate>;
}

function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

function outcomeState(
  event: boolean,
  open: boolean,
  unknown = false,
): OutcomeState {
  if (open) return event ? "open-over" : "open-pending";
  if (event) return "closed-over";
  return unknown ? "closed-unknown" : "closed-under";
}

function makePair(
  a: PreparedChange,
  b: PreparedChange,
  matched: number,
  share: number,
  days: number,
  group: Pair["group"],
): Pair {
  return {
    baseId: a.change.id,
    baseCommit: a.change.mergeCommit,
    laterId: b.change.id,
    laterCommit: b.change.mergeCommit,
    matched,
    laterTotal: b.totalChanged,
    share,
    days,
    commitType: b.change.commitType,
    classification: b.repairType as "type" | "fallback",
    baseBand: a.band,
    group,
  };
}

interface TouchOutcome {
  isCandidate: boolean;
  repairType: "type" | "fallback";
  pair: Pair | null;
}

function classifyCandidateTouch(
  a: PreparedChange,
  b: PreparedChange,
  matched: number,
  open: boolean,
  protocol: Protocol,
): TouchOutcome | null {
  if (b.repairType === null) return null;
  const share = b.totalChanged > 0 ? matched / b.totalChanged : 0;
  const days = elapsedDays(a, b);
  const isCandidate =
    matched >= protocol.candidate.minLines &&
    share >= protocol.candidate.minShare &&
    days <= protocol.candidate.withinDays;
  const pair = open
    ? null
    : makePair(
        a,
        b,
        matched,
        share,
        days,
        isCandidate ? "flagged" : "loosely-flagged",
      );
  return { isCandidate, repairType: b.repairType, pair };
}

function scoreLineTouches(
  a: PreparedChange,
  open: boolean,
  ctx: ReadingContext,
): {
  revision: boolean;
  candidateType: boolean;
  candidateFallback: boolean;
  revisionTouched: number;
  touchedOrders: Set<number>;
  pairs: Pair[];
} {
  let revision = false;
  let candidateType = false;
  let candidateFallback = false;
  let revisionTouched = 0;
  const touchedOrders = new Set<number>();
  const pairs: Pair[] = [];
  for (const touch of ctx.touchesByBase.get(a.order) ?? []) {
    const b = ctx.prepared[touch.laterOrder];
    if (!b || b.change.mergedAt > ctx.cut || !inWindow(a, b, ctx.windowDays))
      continue;
    touchedOrders.add(b.order);
    revision = true;
    revisionTouched += touch.matched;
    if (!ctx.candidateEligibleOrders.has(b.order)) continue;
    const hit = classifyCandidateTouch(a, b, touch.matched, open, ctx.protocol);
    if (hit === null) continue;
    if (hit.isCandidate && hit.repairType === "type") candidateType = true;
    else if (hit.isCandidate) candidateFallback = true;
    if (hit.pair !== null) pairs.push(hit.pair);
  }
  return {
    revision,
    candidateType,
    candidateFallback,
    revisionTouched,
    touchedOrders,
    pairs,
  };
}

function unflaggedControlsFor(
  a: PreparedChange,
  touchedOrders: ReadonlySet<number>,
  ctx: ReadingContext,
): Pair[] {
  const controls: Pair[] = [];
  for (const b of ctx.candidateEligible) {
    if (!inWindow(a, b, ctx.windowDays)) continue;
    if (touchedOrders.has(b.order) || b.repairType === null) continue;
    controls.push(makePair(a, b, 0, 0, elapsedDays(a, b), "unflagged"));
  }
  return controls;
}

function scoreBaseChange(a: PreparedChange, ctx: ReadingContext): BaseScore {
  const open = ctx.cut < a.change.mergedAt + ctx.windowDays * DAY;
  const statedRevert = (ctx.revertsTo.get(a.order) ?? []).some((b) =>
    inWindow(a, b, ctx.windowDays),
  );
  const statedRepair = (ctx.repairsTo.get(a.order) ?? []).some((b) =>
    inWindow(a, b, ctx.windowDays),
  );
  const planned = (ctx.plannedTo.get(a.order) ?? []).some((b) =>
    inWindow(a, b, ctx.windowDays),
  );
  const laterMissing =
    a.linesKnown &&
    ctx.missingLines.some((b) => inWindow(a, b, ctx.windowDays));
  const touches = scoreLineTouches(a, open, ctx);
  const traceableAndComplete =
    !open && a.linesKnown && !laterMissing && !a.noRevision && a.totalAdded > 0;
  const pairs = traceableAndComplete
    ? [...touches.pairs, ...unflaggedControlsFor(a, touches.touchedOrders, ctx)]
    : touches.pairs;
  const linesUnknown = !a.linesKnown || laterMissing;
  const statuses: Record<OutcomeId, OutcomeState> = {
    "stated-revert": outcomeState(statedRevert, open),
    "stated-repair": outcomeState(statedRepair, open),
    "planned-follow-up": outcomeState(planned, open),
    "candidate-type": outcomeState(touches.candidateType, open, linesUnknown),
    "candidate-fallback": outcomeState(
      touches.candidateFallback,
      open,
      linesUnknown,
    ),
    "any-revision": outcomeState(touches.revision, open, linesUnknown),
  };
  const revisionShareEligible =
    !a.linesKnown || (!a.noRevision && a.totalAdded > 0);
  const revisionShare = traceableAndComplete
    ? touches.revisionTouched / a.totalAdded
    : null;
  return { statuses, revisionShareEligible, revisionShare, pairs };
}

function buildBandRates(
  band: Band,
  cells: Record<OutcomeId, StatusCounts>,
  shares: readonly number[],
  eligible: number,
): BandRates {
  const sample = rateOf(cells["stated-revert"]);
  return {
    band,
    den: sample.den,
    rates: ratesOf(cells),
    revisionMedianShare: median(shares),
    revisionSharesCollected: shares.length,
    revisionSharesEligible: eligible,
    revisionShareCoverage: eligible === 0 ? 0 : shares.length / eligible,
  };
}

function aggregateBands(
  prepared: readonly PreparedChange[],
  scores: readonly BaseScore[],
): { bands: BandRates[]; overall: BandRates } {
  const bandCells = new Map<Band, Record<OutcomeId, StatusCounts>>();
  const bandShares = new Map<Band, number[]>();
  const bandEligible = new Map<Band, number>();
  for (const band of BANDS) {
    bandCells.set(band, emptyOutcomeCounts());
    bandShares.set(band, []);
    bandEligible.set(band, 0);
  }
  const overallCells = emptyOutcomeCounts();
  const overallShares: number[] = [];
  let overallEligible = 0;
  for (let i = 0; i < prepared.length; i++) {
    const entry = prepared[i] as PreparedChange;
    const score = scores[i] as BaseScore;
    addStatuses(overallCells, score.statuses);
    addStatuses(
      bandCells.get(entry.band) as Record<OutcomeId, StatusCounts>,
      score.statuses,
    );
    if (score.revisionShareEligible) {
      overallEligible++;
      bandEligible.set(entry.band, (bandEligible.get(entry.band) ?? 0) + 1);
    }
    if (score.revisionShare !== null) {
      overallShares.push(score.revisionShare);
      (bandShares.get(entry.band) as number[]).push(score.revisionShare);
    }
  }
  const bands = BANDS.map((band) =>
    buildBandRates(
      band,
      bandCells.get(band) as Record<OutcomeId, StatusCounts>,
      bandShares.get(band) as number[],
      bandEligible.get(band) ?? 0,
    ),
  );
  const overall = buildBandRates(
    "all",
    overallCells,
    overallShares,
    overallEligible,
  );
  return { bands, overall };
}

function aggregateAttributes(
  prepared: readonly PreparedChange[],
  scores: readonly BaseScore[],
): AttributeComparison[] {
  const cells = new Map<
    string,
    {
      attribute: AttributeKey;
      value: string;
      missing: boolean;
      band: Band;
      counts: Record<OutcomeId, StatusCounts>;
    }
  >();
  for (let i = 0; i < prepared.length; i++) {
    const entry = prepared[i] as PreparedChange;
    const score = scores[i] as BaseScore;
    for (const key of ATTRIBUTE_KEYS) {
      const { value, missing } = attributeEntry(entry.change.attributes, key);
      const cellKey = `${key}\0${missing ? "m" : "o"}\0${value}\0${entry.band}`;
      let cell = cells.get(cellKey);
      if (!cell) {
        cell = {
          attribute: key,
          value,
          missing,
          band: entry.band,
          counts: emptyOutcomeCounts(),
        };
        cells.set(cellKey, cell);
      }
      addStatuses(cell.counts, score.statuses);
    }
  }
  return [...cells.values()]
    .map((cell) => ({
      attribute: cell.attribute,
      value: cell.value,
      missing: cell.missing,
      band: cell.band,
      den: rateOf(cell.counts["stated-revert"]).den,
      rates: ratesOf(cell.counts),
    }))
    .sort((x, y) => {
      const ak =
        ATTRIBUTE_KEYS.indexOf(x.attribute) -
        ATTRIBUTE_KEYS.indexOf(y.attribute);
      if (ak !== 0) return ak;
      if (x.missing !== y.missing) return x.missing ? 1 : -1;
      if (x.value !== y.value) return x.value.localeCompare(y.value);
      return BANDS.indexOf(x.band) - BANDS.indexOf(y.band);
    });
}

function computeReading(ctx: ReadingContext): Reading {
  const scores = ctx.cohort.map((base) => scoreBaseChange(base, ctx));
  const pairs = scores.flatMap((s) => s.pairs);
  const { bands, overall } = aggregateBands(ctx.cohort, scores);
  const attributes = aggregateAttributes(ctx.cohort, scores);
  return { windowDays: ctx.windowDays, bands, overall, attributes, pairs };
}

function indexTouchesByBase(
  traced: readonly TracedChange[],
): Map<number, { laterOrder: number; matched: number }[]> {
  const byBase = new Map<number, { laterOrder: number; matched: number }[]>();
  for (let laterOrder = 0; laterOrder < traced.length; laterOrder++) {
    const trace = traced[laterOrder] as TracedChange;
    for (const [baseOrder, matched] of trace.matchesByBase) {
      const list = byBase.get(baseOrder) ?? [];
      list.push({ laterOrder, matched });
      byBase.set(baseOrder, list);
    }
  }
  return byBase;
}

/**
 * Precedence across resolved statements: planned follow-up > stated revert >
 * stated repair. Mechanical changes never count as reverts, repairs, or
 * candidate repairs.
 */
function indexStatements(prepared: readonly PreparedChange[]): {
  revertsTo: Map<number, PreparedChange[]>;
  repairsTo: Map<number, PreparedChange[]>;
  plannedTo: Map<number, PreparedChange[]>;
} {
  const revertsTo = new Map<number, PreparedChange[]>();
  const repairsTo = new Map<number, PreparedChange[]>();
  const plannedTo = new Map<number, PreparedChange[]>();
  const push = (
    map: Map<number, PreparedChange[]>,
    target: number,
    entry: PreparedChange,
  ) => {
    const list = map.get(target) ?? [];
    list.push(entry);
    map.set(target, list);
  };
  for (const entry of prepared) {
    if (entry.plannedFollowUp !== undefined) {
      push(plannedTo, entry.plannedFollowUp, entry);
      continue;
    }
    if (entry.mechanical) continue;
    if (entry.reverts !== undefined) {
      push(revertsTo, entry.reverts, entry);
      continue;
    }
    if (entry.repairs !== undefined) push(repairsTo, entry.repairs, entry);
  }
  return { revertsTo, repairsTo, plannedTo };
}

function eligibleCandidates(
  prepared: readonly PreparedChange[],
): PreparedChange[] {
  return prepared.filter(
    (entry) =>
      entry.repairType !== null &&
      !entry.mechanical &&
      !entry.noRevision &&
      entry.linesKnown &&
      entry.reverts === undefined &&
      entry.repairs === undefined &&
      entry.plannedFollowUp === undefined,
  );
}

export function analyze(history: History, protocol: Protocol): Analysis {
  const { prepared, traced } = prepare(history, protocol);
  const observed = prepared.filter(
    (entry) => entry.change.mergedAt <= history.cut,
  );
  const cohort = observed.filter((entry) => !entry.change.replayOnly);
  const unmatched = resolveStatements(observed);
  const touchesByBase = indexTouchesByBase(traced);
  const missingLines = observed.filter((entry) => !entry.linesKnown);
  const { revertsTo, repairsTo, plannedTo } = indexStatements(observed);
  const candidateEligible = eligibleCandidates(observed);
  const candidateEligibleOrders = new Set(
    candidateEligible.map((entry) => entry.order),
  );
  const readings: Reading[] = [];
  const seen = new Set<number>();
  for (const days of [protocol.windowDays, protocol.secondWindowDays]) {
    if (seen.has(days)) continue;
    seen.add(days);
    readings.push(
      computeReading({
        prepared,
        cohort,
        protocol,
        windowDays: days,
        cut: history.cut,
        touchesByBase,
        missingLines,
        revertsTo,
        repairsTo,
        plannedTo,
        candidateEligible,
        candidateEligibleOrders,
      }),
    );
  }
  return { readings, unmatched, changes: cohort.length };
}
