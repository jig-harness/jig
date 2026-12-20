// Scope: overlap cost, tier, bound, patience/promotion and serialized-area holds
// ported from v0.442.5 (`plugin/dispatch/lib/overlap.ts`, `overlap-config.ts`,
// `overlap-plan.ts`, `serial-pickups.ts`). Pure and deterministic.
import { bareDir, globReachesDir, globsMeet, matchesGlob } from "./glob.ts";
import {
  type Footprint,
  type InFlightWork,
  type OverlapSettings,
  type OverlapTier,
  type OverlapWait,
  type PatienceKey,
  UNKNOWN_FOOTPRINT,
} from "./types.ts";

const HOUR_MS = 3_600_000;

/** Default overlap settings from v0.442.5 (`plugin/dispatch/lib/overlap-config.ts`). */
export const DEFAULT_OVERLAP: OverlapSettings = {
  maxPerFile: 4,
  patienceMs: {
    urgent: 0,
    high: 30 * 60_000,
    medium: 2 * HOUR_MS,
    low: 6 * HOUR_MS,
    none: 6 * HOUR_MS,
  },
  fileRate: 0.5,
  areaRate: 0.2,
  unknownCost: 0.5,
  ignore: [],
  quietAfterMs: 14 * 24 * HOUR_MS,
  boundPatienceMs: 24 * HOUR_MS,
  expedite: ["urgent"],
  holdTier3: false,
};

/** Resolve partial overlap overrides against `DEFAULT_OVERLAP`. */
export function resolveOverlapSettings(
  overrides: Partial<OverlapSettings> | undefined,
): OverlapSettings {
  if (overrides === undefined) return DEFAULT_OVERLAP;
  return {
    ...DEFAULT_OVERLAP,
    ...overrides,
    patienceMs: {
      ...DEFAULT_OVERLAP.patienceMs,
      ...(overrides.patienceMs ?? {}),
    },
    ignore: overrides.ignore ?? DEFAULT_OVERLAP.ignore,
    expedite: overrides.expedite ?? DEFAULT_OVERLAP.expedite,
  };
}

/** Map numeric tracker priority (1 urgent..4 low, 0/undefined none) to patience key. */
export function patienceKeyOf(priority: number | undefined): PatienceKey {
  switch (priority) {
    case 1:
      return "urgent";
    case 2:
      return "high";
    case 3:
      return "medium";
    case 4:
      return "low";
    default:
      return "none";
  }
}

export interface OverlapModel {
  readonly settings: OverlapSettings;
  rate(path: string): number;
  areaGlobs(area: string): readonly string[];
  ignored(path: string): boolean;
}

export interface OverlapUnit {
  readonly path: string;
  readonly rate: number;
  readonly coarse: boolean;
}

export interface OverlapShare {
  readonly work: InFlightWork;
  readonly units: readonly OverlapUnit[];
  readonly chance: number;
}

export interface FootprintEvaluation {
  readonly unknown: boolean;
  readonly incomplete: boolean;
  readonly cost: number;
  readonly shares: readonly OverlapShare[];
  readonly bound: {
    readonly path: string;
    readonly work: readonly InFlightWork[];
  } | null;
  readonly boundPaths: readonly string[];
}

export interface OverlapCandidate {
  readonly workId: string;
  readonly priority: PatienceKey;
  readonly footprint: Footprint;
}

export interface PlacedOverlap {
  readonly candidate: OverlapCandidate;
  readonly rank: number;
  readonly evaluation: FootprintEvaluation;
  readonly raw: OverlapTier;
  readonly tier: OverlapTier;
  readonly expedited: boolean;
  readonly promoted: boolean;
  readonly patienceSpent: boolean;
  readonly patienceEndsMs: number | null;
  readonly promotesAtMs: number | null;
  readonly wait: OverlapWait | null;
}

export interface SerialCandidate {
  readonly workId: string;
  readonly itemIds: readonly string[];
  readonly footprint: Footprint;
  readonly expedited: boolean;
}

export interface SerialHold {
  readonly area: string;
  readonly behind: string;
  readonly unknown: "candidate" | "occupant" | null;
  readonly reason: string;
}

type Element =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "dir"; readonly path: string }
  | { readonly kind: "area"; readonly key: string };

const unique = (values: readonly string[]): string[] => [...new Set(values)];

/** Build an `OverlapModel` from pure repository facts. */
export function createOverlapModel(input: {
  readonly settings?: Partial<OverlapSettings> | undefined;
  readonly fileRates?: Readonly<Record<string, number>> | undefined;
  readonly areaGlobs?: Readonly<Record<string, readonly string[]>> | undefined;
}): OverlapModel {
  const settings = resolveOverlapSettings(input.settings);
  const rates = input.fileRates ?? {};
  const globs = input.areaGlobs ?? {};
  return {
    settings,
    rate(path: string): number {
      const configured = rates[path];
      return configured !== undefined ? configured : settings.fileRate;
    },
    areaGlobs(area: string): readonly string[] {
      return globs[area] ?? [];
    },
    ignored(path: string): boolean {
      return settings.ignore.some((pattern) => matchesGlob(path, pattern));
    },
  };
}

function normalizeDir(dir: string): string | null {
  const clean = bareDir(dir);
  return clean === "" ? null : `${clean}/`;
}

/** Canonical footprint with deduplicated paths, normalized trailing dir slashes, and ignored paths stripped. */
export function canonicalFootprint(
  footprint: Footprint,
  model: OverlapModel,
): Footprint {
  const rawDirs = [
    ...footprint.dirs,
    ...footprint.files.filter((f) => f.endsWith("/")),
  ];
  const dirs = unique(
    rawDirs.map(normalizeDir).filter((d): d is string => d !== null),
  ).filter((d) => !model.ignored(d));
  return {
    known: footprint.known,
    ...(footprint.incomplete === true ? { incomplete: true } : {}),
    files: unique(footprint.files).filter(
      (f) => !f.endsWith("/") && !model.ignored(f),
    ),
    dirs,
    areas: unique(footprint.areas),
  };
}

/** Combine member footprints for a batch, marking `incomplete` when only some are known. */
export function combinedFootprint(parts: readonly Footprint[]): Footprint {
  const [only] = parts;
  if (parts.length === 1 && only !== undefined) return only;
  const known = parts.filter((f) => f.known);
  if (known.length === 0) return UNKNOWN_FOOTPRINT;
  const union = (pick: (f: Footprint) => readonly string[]) =>
    unique(known.flatMap(pick));
  return {
    known: true,
    files: union((f) => f.files),
    dirs: union((f) => f.dirs),
    areas: union((f) => f.areas),
    ...(known.length < parts.length || known.some((f) => f.incomplete === true)
      ? { incomplete: true }
      : {}),
  };
}

/**
 * Combine member waits for a batch without granting a subset's progress to every
 * member: the batch starts patience at the latest member start, and a tier-3
 * timer or promotion applies only once every member has one (taking the latest).
 * A member with no prior wait starts waiting at `nowMs`.
 */
export function combinedWait(
  waits: readonly (OverlapWait | undefined)[],
  nowMs: number,
): OverlapWait | undefined {
  if (waits.every((w) => w === undefined)) return undefined;
  const kept = waits.filter((w): w is OverlapWait => w !== undefined);
  const latest = (values: readonly (number | null)[]) => {
    const some = values.filter((v): v is number => v !== null);
    return some.length === 0 ? null : Math.max(...some);
  };
  const allWaitingTier3 = waits.every(
    (w) => w !== undefined && w.tier3SinceMs !== null,
  );
  const allPromoted = waits.every(
    (w) => w !== undefined && w.promotedMs !== null,
  );
  return {
    sinceMs: Math.max(...waits.map((w) => w?.sinceMs ?? nowMs)),
    tier3SinceMs: allWaitingTier3
      ? latest(kept.map((w) => w.tier3SinceMs))
      : null,
    promotedMs: allPromoted ? latest(kept.map((w) => w.promotedMs)) : null,
  };
}

function elementsOf(footprint: Footprint): Element[] {
  return [
    ...footprint.files.map((path) => ({ kind: "file" as const, path })),
    ...footprint.dirs.map((path) => ({ kind: "dir" as const, path })),
    ...footprint.areas.map((key) => ({ kind: "area" as const, key })),
  ];
}

function holdsElement(
  x: Element,
  y: Element,
  model: Pick<OverlapModel, "areaGlobs">,
): boolean {
  if (x.kind === "file") return false;
  if (x.kind === "dir") {
    if (y.kind === "file" || y.kind === "dir") return y.path.startsWith(x.path);
    return model
      .areaGlobs(y.key)
      .some((g) => globReachesDir(g, bareDir(x.path)));
  }
  const globs = model.areaGlobs(x.key);
  if (y.kind === "file") return globs.some((g) => matchesGlob(y.path, g));
  if (y.kind === "dir") {
    return globs.some((g) => globReachesDir(g, bareDir(y.path)));
  }
  if (x.key === y.key) return true;
  const other = model.areaGlobs(y.key);
  return globs.some((g) => other.some((h) => globsMeet(g, h)));
}

/** Whether a known footprint reaches a change area (generated/ignored paths still count). */
export function reachesArea(
  footprint: Footprint,
  area: string,
  model: Pick<OverlapModel, "areaGlobs">,
): boolean {
  if (!footprint.known) return false;
  const target: Element = { kind: "area", key: area };
  const dirs = unique(
    [...footprint.dirs, ...footprint.files.filter((f) => f.endsWith("/"))]
      .map(normalizeDir)
      .filter((d): d is string => d !== null),
  );
  const files = footprint.files.filter((f) => !f.endsWith("/"));
  return elementsOf({ ...footprint, files, dirs }).some(
    (e) => holdsElement(target, e, model) || holdsElement(e, target, model),
  );
}

function describeElement(e: Element): string {
  return e.kind === "area" ? `area ${e.key}` : e.path;
}

/** Shared units between two canonicalized footprints. */
export function sharedUnits(
  c: Footprint,
  w: Footprint,
  model: OverlapModel,
): OverlapUnit[] {
  const theirs = new Set(w.files);
  const files = c.files.filter((f) => theirs.has(f));
  const matched = files.map((path) => ({ kind: "file" as const, path }));
  const holdsMatch = (e: Element) =>
    e.kind !== "file" && matched.some((m) => holdsElement(e, m, model));
  const coarse: string[] = [];
  const ours = elementsOf(c);
  const others = elementsOf(w);
  const consider = (x: Element, y: Element) => {
    if (x.kind === "file" || !holdsElement(x, y, model)) return;
    if (holdsMatch(x) || holdsMatch(y)) return;
    coarse.push(describeElement(x));
  };
  for (const x of ours) for (const y of others) consider(x, y);
  for (const x of others) for (const y of ours) consider(x, y);
  const units: OverlapUnit[] = files.map((path) => ({
    path,
    rate: model.rate(path),
    coarse: false,
  }));
  if (coarse.length > 0) {
    const representative = unique(coarse).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    )[0] as string;
    units.push({
      path: representative,
      rate: model.settings.areaRate,
      coarse: true,
    });
  }
  return units;
}

/** `P(C, W) = 1 - ∏ (1 - rate(u))`. */
export function roundChance(units: readonly OverlapUnit[]): number {
  return 1 - units.reduce((left, unit) => left * (1 - unit.rate), 1);
}

function boundsOf(
  c: Footprint,
  inFlight: readonly InFlightWork[],
  model: OverlapModel,
): Array<{ readonly path: string; readonly work: readonly InFlightWork[] }> {
  const max = model.settings.maxPerFile;
  if (max <= 0) return [];
  const bounds: Array<{
    readonly path: string;
    readonly work: readonly InFlightWork[];
  }> = [];
  for (const path of c.files) {
    const work = inFlight.filter(
      (w) =>
        !w.quiet &&
        w.footprint.known &&
        canonicalFootprint(w.footprint, model).files.includes(path),
    );
    if (work.length >= max) bounds.push({ path, work });
  }
  return bounds.sort(
    (a, b) =>
      b.work.length - a.work.length ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
}

/** Evaluate a candidate footprint's overlap cost and file bounds against in-flight work. */
export function evaluateFootprint(
  candidate: Footprint,
  inFlight: readonly InFlightWork[],
  model: OverlapModel,
): FootprintEvaluation {
  if (!candidate.known) {
    return {
      unknown: true,
      incomplete: false,
      cost: model.settings.unknownCost,
      shares: [],
      bound: null,
      boundPaths: [],
    };
  }
  const c = canonicalFootprint(candidate, model);
  const shares: OverlapShare[] = [];
  for (const work of inFlight) {
    if (!work.footprint.known) continue;
    const units = sharedUnits(
      c,
      canonicalFootprint(work.footprint, model),
      model,
    );
    if (units.length === 0) continue;
    const chance = roundChance(units);
    if (chance > 0) shares.push({ work, units, chance });
  }
  const incomplete = candidate.incomplete === true;
  const cost =
    shares.reduce((sum, s) => sum + s.chance, 0) +
    (incomplete ? model.settings.unknownCost : 0);
  const bounds = boundsOf(c, inFlight, model);
  return {
    unknown: false,
    incomplete,
    cost,
    shares,
    bound: bounds[0] ?? null,
    boundPaths: bounds.map((b) => b.path),
  };
}

function rawTierOf(evaluation: FootprintEvaluation): OverlapTier {
  if (evaluation.bound !== null) return 3;
  return evaluation.cost > 0 ? 2 : 1;
}

function shouldPromote(
  raw: OverlapTier,
  tier3SinceMs: number | null,
  nowMs: number,
  boundPatienceMs: number,
): boolean {
  return (
    raw === 3 && tier3SinceMs !== null && nowMs - tier3SinceMs > boundPatienceMs
  );
}

function nextWaitOf(
  previous: OverlapWait | undefined,
  raw: OverlapTier,
  nowMs: number,
  settings: OverlapSettings,
): OverlapWait | null {
  if (previous === undefined && raw === 1) return null;
  const base: OverlapWait = previous ?? {
    sinceMs: nowMs,
    tier3SinceMs: null,
    promotedMs: null,
  };
  const tier3SinceMs = raw === 3 ? (base.tier3SinceMs ?? nowMs) : null;
  const promotedMs =
    base.promotedMs ??
    (shouldPromote(raw, tier3SinceMs, nowMs, settings.boundPatienceMs)
      ? nowMs
      : null);
  return { sinceMs: base.sinceMs, tier3SinceMs, promotedMs };
}

function patienceEndOf(
  candidate: OverlapCandidate,
  evaluation: FootprintEvaluation,
  raw: OverlapTier,
  wait: OverlapWait | null,
  settings: OverlapSettings,
): number | null {
  if (raw !== 2 || wait === null || wait.promotedMs !== null) return null;
  if (settings.expedite.includes(candidate.priority)) return null;
  return Math.ceil(
    wait.sinceMs + settings.patienceMs[candidate.priority] * evaluation.cost,
  );
}

function promotionDeadlineOf(
  expedited: boolean,
  promoted: boolean,
  raw: OverlapTier,
  wait: OverlapWait | null,
  boundPatienceMs: number,
): number | null {
  if (expedited || promoted || raw !== 3 || wait?.tier3SinceMs == null) {
    return null;
  }
  return wait.tier3SinceMs + boundPatienceMs + 1;
}

function placeCandidate(
  candidate: OverlapCandidate,
  rank: number,
  evaluation: FootprintEvaluation,
  previous: OverlapWait | undefined,
  nowMs: number,
  settings: OverlapSettings,
): PlacedOverlap {
  const raw = rawTierOf(evaluation);
  const expedited = settings.expedite.includes(candidate.priority);
  const wait = expedited
    ? (previous ?? null)
    : nextWaitOf(previous, raw, nowMs, settings);
  const promoted = wait?.promotedMs != null;
  const ends = patienceEndOf(candidate, evaluation, raw, wait, settings);
  const patienceSpent = ends !== null && nowMs >= ends;
  const tier: OverlapTier = expedited || promoted || patienceSpent ? 1 : raw;
  const promotesAtMs = promotionDeadlineOf(
    expedited,
    promoted,
    raw,
    wait,
    settings.boundPatienceMs,
  );
  return {
    candidate,
    rank,
    evaluation,
    raw,
    tier,
    expedited,
    promoted,
    patienceSpent,
    patienceEndsMs: patienceSpent ? null : ends,
    promotesAtMs,
    wait,
  };
}

/** Place one member against an already-evaluated footprint using its own prior wait. */
export function placeMemberOverlap(
  candidate: OverlapCandidate,
  evaluation: FootprintEvaluation,
  previous: OverlapWait | undefined,
  nowMs: number,
  settings: OverlapSettings,
): PlacedOverlap {
  return placeCandidate(candidate, 0, evaluation, previous, nowMs, settings);
}

function pickNextPlaced(
  placed: readonly PlacedOverlap[],
): PlacedOverlap | undefined {
  const expedited = placed.find((p) => p.expedited);
  if (expedited !== undefined) return expedited;
  const promoted = placed
    .filter((p) => p.promoted)
    .sort(
      (a, b) =>
        (a.wait?.sinceMs ?? 0) - (b.wait?.sinceMs ?? 0) || a.rank - b.rank,
    );
  if (promoted[0] !== undefined) return promoted[0];
  for (const tier of [1, 2, 3] as const) {
    const first = placed.find((p) => p.tier === tier);
    if (first !== undefined) return first;
  }
  return undefined;
}

/**
 * Step through candidates by overlap tier (expedited -> promoted -> tier 1 -> 2 -> 3),
 * dynamically reweighing remaining candidates whenever an admitted candidate adds work in flight.
 */
export function* overlapTurns(
  candidates: readonly OverlapCandidate[],
  inFlight: readonly InFlightWork[],
  waits: ReadonlyMap<string, OverlapWait>,
  model: OverlapModel,
  nowMs: number,
): Generator<PlacedOverlap, void, boolean> {
  const work: InFlightWork[] = [...inFlight];
  const weigh = (candidate: OverlapCandidate, rank: number) =>
    placeCandidate(
      candidate,
      rank,
      evaluateFootprint(candidate.footprint, work, model),
      waits.get(candidate.workId),
      nowMs,
      model.settings,
    );
  let remaining = candidates.map((candidate, rank) => weigh(candidate, rank));
  for (
    let taken = pickNextPlaced(remaining);
    taken !== undefined;
    taken = pickNextPlaced(remaining)
  ) {
    const admitted = yield taken;
    const { rank } = taken;
    remaining = remaining.filter((r) => r.rank !== rank);
    if (!admitted) continue;
    work.push({
      kind: "pickup",
      ref: taken.candidate.workId,
      workId: taken.candidate.workId,
      footprint: taken.candidate.footprint,
      quiet: false,
    });
    remaining = remaining.map(({ candidate, rank: r }) => weigh(candidate, r));
  }
}

/** Project overlap placement assuming each candidate starts (except held tier-3 when configured). */
export function walkOverlap(
  candidates: readonly OverlapCandidate[],
  inFlight: readonly InFlightWork[],
  waits: ReadonlyMap<string, OverlapWait>,
  model: OverlapModel,
  nowMs: number,
): PlacedOverlap[] {
  const turns = overlapTurns(candidates, inFlight, waits, model, nowMs);
  const placed: PlacedOverlap[] = [];
  let turn = turns.next();
  while (!turn.done) {
    const current = turn.value;
    placed.push(current);
    const admit = !(model.settings.holdTier3 === true && current.tier === 3);
    turn = turns.next(admit);
  }
  return placed;
}

/** Compute one member's individual next wait (never inheriting another batch member's earlier wait). */
export function advanceMemberWait(
  previous: OverlapWait | undefined,
  raw: OverlapTier,
  expedited: boolean,
  nowMs: number,
  settings: OverlapSettings,
): OverlapWait | null {
  if (expedited) return previous ?? null;
  return nextWaitOf(previous, raw, nowMs, settings);
}

/** Whether a candidate's footprint cannot exclude any serialized area (unknown or incomplete batch). */
export const isOpenEndedFootprint = (footprint: Footprint): boolean =>
  !footprint.known || footprint.incomplete === true;

const isOpenEnded = isOpenEndedFootprint;

function serialHoldReason(
  area: string,
  behind: string,
  unknown: SerialHold["unknown"],
): string {
  const tail =
    unknown === "candidate"
      ? ", footprint unknown"
      : unknown === "occupant"
        ? `, ${behind}'s footprint unknown`
        : "";
  return `held: serialized behind ${behind} in ${area}${tail}`;
}

function smallestRef(work: readonly InFlightWork[]): InFlightWork | undefined {
  let best: InFlightWork | undefined;
  for (const w of work) {
    if (best === undefined || w.ref < best.ref) best = w;
  }
  return best;
}

function areaOccupant(
  area: string,
  work: readonly InFlightWork[],
  model: Pick<OverlapModel, "areaGlobs">,
): { readonly ref: string; readonly known: boolean } | null {
  const reaching = smallestRef(
    work.filter((w) => reachesArea(w.footprint, area, model)),
  );
  if (reaching !== undefined) return { ref: reaching.ref, known: true };
  const open = smallestRef(work.filter((w) => isOpenEnded(w.footprint)));
  return open === undefined ? null : { ref: open.ref, known: false };
}

function blockingInFlightFor(
  candidate: SerialCandidate,
  work: readonly InFlightWork[],
): InFlightWork[] {
  const ownItems = new Set(candidate.itemIds);
  return work.filter((w) => {
    if (w.kind !== "pull-request") return true;
    if (candidate.expedited) return false;
    return !(w.linkedItemIds ?? []).some((id) => ownItems.has(id));
  });
}

function firstAreaHold(
  candidate: SerialCandidate,
  areas: readonly string[],
  others: readonly InFlightWork[],
  model: Pick<OverlapModel, "areaGlobs">,
): SerialHold | undefined {
  for (const area of areas) {
    const reaches = reachesArea(candidate.footprint, area, model);
    if (!reaches && !isOpenEnded(candidate.footprint)) continue;
    const occupant = areaOccupant(area, others, model);
    if (occupant === null) continue;
    const unknown: SerialHold["unknown"] = !reaches
      ? "candidate"
      : occupant.known
        ? null
        : "occupant";
    return {
      area,
      behind: occupant.ref,
      unknown,
      reason: serialHoldReason(area, occupant.ref, unknown),
    };
  }
  return undefined;
}

/**
 * Evaluate serialized-area holds for pickups in rank order (expedited first),
 * adding each non-held pickup to in-flight work before checking the rest.
 */
export function serialPickupHolds(input: {
  readonly areas: readonly string[];
  readonly areaGlobs: (area: string) => readonly string[];
  readonly candidates: readonly SerialCandidate[];
  readonly inFlight: readonly InFlightWork[];
}): Map<string, SerialHold> {
  const held = new Map<string, SerialHold>();
  if (input.areas.length === 0 || input.candidates.length === 0) return held;
  const model = { areaGlobs: input.areaGlobs };
  const ordered = [
    ...input.candidates.filter((c) => c.expedited),
    ...input.candidates.filter((c) => !c.expedited),
  ];
  const work: InFlightWork[] = [...input.inFlight];
  for (const candidate of ordered) {
    const others = blockingInFlightFor(candidate, work);
    const foundHold = firstAreaHold(candidate, input.areas, others, model);
    if (foundHold !== undefined) {
      held.set(candidate.workId, foundHold);
      continue;
    }
    work.push({
      kind: "pickup",
      ref: candidate.workId,
      workId: candidate.workId,
      footprint: candidate.footprint,
      quiet: false,
    });
  }
  return held;
}

/** Evaluate a serialized-area hold for one candidate against existing occupants. */
export function serialPickupHold(input: {
  readonly areas: readonly string[];
  readonly areaGlobs: (area: string) => readonly string[];
  readonly candidate: SerialCandidate;
  readonly inFlight: readonly InFlightWork[];
}): SerialHold | undefined {
  if (input.areas.length === 0) return undefined;
  const model = { areaGlobs: input.areaGlobs };
  return firstAreaHold(
    input.candidate,
    input.areas,
    blockingInFlightFor(input.candidate, input.inFlight),
    model,
  );
}
