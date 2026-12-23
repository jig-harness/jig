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

type Status = "over" | "under" | "open" | "unknown";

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
  over: number;
  under: number;
  open: number;
  unknown: number;
}

export interface Pair {
  baseId: string;
  laterId: string;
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
}

export interface AttributeComparison {
  attribute: AttributeKey;
  value: string;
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

export interface Unmatched {
  reverts: { change: string; target: string }[];
  repairs: { change: string; target: string }[];
  plannedFollowUps: { change: string; target: string }[];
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
  addedCounts: Map<string, Map<bigint, number>>;
  removedCounts: Map<string, Map<bigint, number>>;
  totalAdded: number;
  totalChanged: number;
  noRevision: boolean;
  mechanical: boolean;
  repairType: "type" | "fallback" | null;
  reverts?: string;
  repairs?: string;
  plannedFollowUp?: string;
}

const emptyCounts = (): Map<string, Map<bigint, number>> => new Map();

function countLines(edits: readonly ChangeEditLike[]): {
  added: Map<string, Map<bigint, number>>;
  removed: Map<string, Map<bigint, number>>;
  totalAdded: number;
  totalChanged: number;
} {
  const added = emptyCounts();
  const removed = emptyCounts();
  let totalAdded = 0;
  let totalChanged = 0;
  const bump = (
    map: Map<string, Map<bigint, number>>,
    path: string,
    key: bigint,
  ) => {
    let lines = map.get(path);
    if (!lines) {
      lines = new Map();
      map.set(path, lines);
    }
    lines.set(key, (lines.get(key) ?? 0) + 1);
  };
  for (const edit of edits)
    for (const key of edit.added) {
      bump(added, edit.path, key);
      totalAdded++;
      totalChanged++;
    }
  for (const edit of edits)
    for (const key of edit.removed) {
      bump(removed, edit.path, key);
      totalChanged++;
    }
  return { added, removed, totalAdded, totalChanged };
}

interface ChangeEditLike {
  path: string;
  added: bigint[];
  removed: bigint[];
}

function sameCounts(
  a: Map<string, Map<bigint, number>>,
  b: Map<string, Map<bigint, number>>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [path, map] of a) {
    const other = b.get(path);
    if (!other || other.size !== map.size) return false;
    for (const [key, count] of map) if (other.get(key) !== count) return false;
  }
  return true;
}

function bandFor(lines: number, p: Protocol): Band {
  if (lines <= p.sizeBands.smallMaxLines) return "small";
  if (lines <= p.sizeBands.mediumMaxLines) return "medium";
  return "large";
}

function prepare(
  history: History,
  protocol: Protocol,
): { prepared: PreparedChange[]; unmatched: Unmatched } {
  const leftOut = pathMatcher([
    ...protocol.leftOutPaths,
    ...(history.declaredLeftOutPaths ?? []),
  ]);
  const mechanicalTypes = new Set(
    protocol.mechanical.commitTypes.map((x) => x.toLowerCase()),
  );
  const mechPatterns = protocol.mechanical.titlePatterns.map(
    (x) => new RegExp(x, "i"),
  );
  const repairTypes = new Set(protocol.repairTypes.map((x) => x.toLowerCase()));
  const repairPatterns = protocol.repairTitlePatterns.map(
    (x) => new RegExp(x, "i"),
  );
  const repairLabels = new Set(
    protocol.repairLabels.map((x) => x.toLowerCase()),
  );
  const prepared = history.changes.map((change, order): PreparedChange => {
    const linesKnown = change.edits !== undefined;
    const type = change.commitType?.toLowerCase();
    const mechanical =
      change.mechanical === true ||
      (type !== undefined && mechanicalTypes.has(type)) ||
      mechPatterns.some((re) => re.test(change.subject));
    let repairType: "type" | "fallback" | null = null;
    if (change.commitType !== undefined) {
      repairType = type !== undefined && repairTypes.has(type) ? "type" : null;
    } else if (
      repairPatterns.some((re) => re.test(change.subject)) ||
      (change.labels ?? []).some((l) => repairLabels.has(l.toLowerCase()))
    ) {
      repairType = "fallback";
    }
    if (!linesKnown)
      return {
        change,
        order,
        band: "unknown",
        linesKnown,
        addedCounts: emptyCounts(),
        removedCounts: emptyCounts(),
        totalAdded: 0,
        totalChanged: 0,
        noRevision: false,
        mechanical,
        repairType,
      };
    const relevant = (change.edits ?? []).filter((edit) => !leftOut(edit.path));
    const all = countLines(relevant);
    // A whitespace-only change (the same lines added and removed at a path)
    // is no revision, as is a rename with no line changes.
    const kept = [
      ...new Set([...all.added.keys(), ...all.removed.keys()]),
    ].filter((path) => {
      const added = all.added.get(path) ?? new Map<bigint, number>();
      const removed = all.removed.get(path) ?? new Map<bigint, number>();
      return !sameCounts(new Map([[path, added]]), new Map([[path, removed]]));
    });
    const changed: ChangeEditLike[] = [];
    for (const path of kept) {
      changed.push({
        path,
        added: expand(all.added.get(path) ?? new Map()),
        removed: expand(all.removed.get(path) ?? new Map()),
      });
    }
    const counted = countLines(changed);
    const noRevision = kept.length === 0 || mechanical;
    return {
      change,
      order,
      band: bandFor(counted.totalChanged, protocol),
      linesKnown,
      addedCounts: noRevision ? emptyCounts() : counted.added,
      removedCounts: noRevision ? emptyCounts() : counted.removed,
      totalAdded: noRevision ? 0 : counted.totalAdded,
      totalChanged: counted.totalChanged,
      noRevision,
      mechanical,
      repairType,
    };
  });
  // Resolve statements to a change id by id, then by a commit prefix.
  const byId = new Map<string, PreparedChange[]>();
  const shas: { sha: string; id: string }[] = [];
  for (const entry of prepared) {
    const list = byId.get(entry.change.id) ?? [];
    list.push(entry);
    byId.set(entry.change.id, list);
    shas.push({
      sha: entry.change.mergeCommit.toLowerCase(),
      id: entry.change.id,
    });
    for (const sha of entry.change.commits ?? [])
      shas.push({ sha: sha.toLowerCase(), id: entry.change.id });
  }
  const resolve = (raw: string | undefined): string | undefined => {
    if (raw === undefined) return undefined;
    const normalized = normalizeTarget(raw);
    if (byId.has(normalized)) return normalized;
    const text = raw.trim().toLowerCase();
    if (/^[0-9a-f]{7,64}$/.test(text)) {
      const hit = shas.find((entry) => entry.sha.startsWith(text));
      if (hit) return hit.id;
    }
    return undefined;
  };
  const unmatched: Unmatched = {
    reverts: [],
    repairs: [],
    plannedFollowUps: [],
  };
  for (const entry of prepared) {
    const change = entry.change;
    if (change.reverts !== undefined) {
      const resolved = resolve(change.reverts);
      if (resolved === undefined)
        unmatched.reverts.push({
          change: change.id,
          target: change.reverts,
        });
      else entry.reverts = resolved;
    }
    if (change.repairs !== undefined) {
      const resolved = resolve(change.repairs);
      if (resolved === undefined)
        unmatched.repairs.push({
          change: change.id,
          target: change.repairs,
        });
      else entry.repairs = resolved;
    }
    if (change.plannedFollowUp !== undefined) {
      const resolved = resolve(change.plannedFollowUp);
      if (resolved === undefined)
        unmatched.plannedFollowUps.push({
          change: change.id,
          target: change.plannedFollowUp,
        });
      else entry.plannedFollowUp = resolved;
    }
  }
  return { prepared, unmatched };
}

function expand(map: Map<bigint, number>): bigint[] {
  return [...map.entries()].flatMap(([key, count]) =>
    Array.from({ length: count }, () => key),
  );
}

function attributeValue(
  attributes: Attributes | undefined,
  key: AttributeKey,
): string {
  const value = attributes?.[key];
  if (value === undefined) return "unknown";
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value);
}

function rateOf(counts: StatusCounts): Rate {
  const den = counts.over + counts.under + counts.open + counts.unknown;
  if (den === 0)
    return {
      ...counts,
      den,
      low: 0,
      high: 0,
      coverage: 0,
    };
  return {
    ...counts,
    den,
    low: counts.over / den,
    high: (counts.over + counts.open + counts.unknown) / den,
    coverage: (counts.over + counts.under) / den,
  };
}

function emptyStatusCounts(): Record<OutcomeId, StatusCounts> {
  return Object.fromEntries(
    OUTCOME_IDS.map((id) => [id, { over: 0, under: 0, open: 0, unknown: 0 }]),
  ) as Record<OutcomeId, StatusCounts>;
}

function addStatus(
  counts: Record<OutcomeId, StatusCounts>,
  statuses: Record<OutcomeId, Status>,
): void {
  for (const id of OUTCOME_IDS) counts[id][statuses[id]]++;
}

function ratesOf(
  counts: Record<OutcomeId, StatusCounts>,
): Record<OutcomeId, Rate> {
  return Object.fromEntries(
    OUTCOME_IDS.map((id) => [id, rateOf(counts[id])]),
  ) as Record<OutcomeId, Rate>;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

function computeReading(
  prepared: readonly PreparedChange[],
  protocol: Protocol,
  windowDays: number,
  cut: number,
  removalIndex: Map<string, number[]>,
  missingLines: readonly PreparedChange[],
  revertsTo: Map<string, PreparedChange[]>,
  repairsTo: Map<string, PreparedChange[]>,
  plannedTo: Map<string, PreparedChange[]>,
  candidateEligible: readonly PreparedChange[],
): Reading {
  const pairs: Pair[] = [];
  const statuses: Record<OutcomeId, Status>[] = [];
  const revisionShares: (number | null)[] = [];
  const candidateEligibleOrders = new Set(
    candidateEligible.map((entry) => entry.order),
  );

  for (const a of prepared) {
    const end = a.change.mergedAt + windowDays * DAY;
    const open = cut < end;
    const inWindow = (b: PreparedChange) =>
      b.order > a.order &&
      b.change.mergedAt >= a.change.mergedAt &&
      b.change.mergedAt <= end;
    const events = {
      statedRevert: false,
      statedRepair: false,
      planned: false,
      candidateType: false,
      candidateFallback: false,
      revision: false,
    };
    let revisionTouched = 0;
    for (const b of revertsTo.get(a.change.id) ?? [])
      if (inWindow(b)) events.statedRevert = true;
    for (const b of repairsTo.get(a.change.id) ?? [])
      if (inWindow(b) && !b.mechanical && b.plannedFollowUp === undefined)
        events.statedRepair = true;
    for (const b of plannedTo.get(a.change.id) ?? [])
      if (inWindow(b)) events.planned = true;
    const laterMissing =
      a.linesKnown && missingLines.some((b) => inWindow(b) && !b.mechanical);

    const remaining = new Map<string, Map<bigint, number>>();
    for (const [path, map] of a.addedCounts) remaining.set(path, new Map(map));
    const candidateOrders = new Set<number>();
    for (const [path, map] of a.addedCounts)
      for (const key of map.keys()) {
        const list = removalIndex.get(`${path}\0${key}`);
        if (!list) continue;
        for (const order of list) {
          if (order <= a.order) continue;
          const b = prepared[order];
          if (!b) continue;
          if (b.change.mergedAt < a.change.mergedAt) continue;
          if (b.change.mergedAt > end) continue;
          candidateOrders.add(order);
        }
      }
    const matchedByOrder = new Map<number, number>();
    for (const order of [...candidateOrders].sort((x, y) => x - y)) {
      const b = prepared[order];
      if (!b) continue;
      let matched = 0;
      for (const [path, remMap] of remaining) {
        const removed = b.removedCounts.get(path);
        if (!removed) continue;
        for (const [key, count] of [...remMap.entries()]) {
          const available = removed.get(key) ?? 0;
          if (available === 0) continue;
          const take = Math.min(count, available);
          matched += take;
          if (count === take) remMap.delete(key);
          else remMap.set(key, count - take);
        }
      }
      matchedByOrder.set(order, matched);
      if (matched === 0) continue;
      events.revision = true;
      revisionTouched += matched;
      if (!candidateEligibleOrders.has(order)) continue;
      const share = b.totalChanged > 0 ? matched / b.totalChanged : 0;
      const days = (b.change.mergedAt - a.change.mergedAt) / DAY;
      const isCandidate =
        matched >= protocol.candidate.minLines &&
        share >= protocol.candidate.minShare &&
        days <= protocol.candidate.withinDays;
      if (isCandidate) {
        if (b.repairType === "type") events.candidateType = true;
        else events.candidateFallback = true;
        if (!open && b.repairType !== null)
          pairs.push({
            baseId: a.change.id,
            laterId: b.change.id,
            matched,
            laterTotal: b.totalChanged,
            share,
            days,
            commitType: b.change.commitType,
            classification: b.repairType,
            baseBand: a.band,
            group: "flagged",
          });
      } else if (!open && b.repairType !== null) {
        pairs.push({
          baseId: a.change.id,
          laterId: b.change.id,
          matched,
          laterTotal: b.totalChanged,
          share,
          days,
          commitType: b.change.commitType,
          classification: b.repairType,
          baseBand: a.band,
          group: "loosely-flagged",
        });
      }
    }
    if (!open && a.linesKnown) {
      for (const b of candidateEligible) {
        if (!inWindow(b)) continue;
        if ((matchedByOrder.get(b.order) ?? 0) !== 0) continue;
        if (b.repairType === null) continue;
        pairs.push({
          baseId: a.change.id,
          laterId: b.change.id,
          matched: 0,
          laterTotal: b.totalChanged,
          share: 0,
          days: (b.change.mergedAt - a.change.mergedAt) / DAY,
          commitType: b.change.commitType,
          classification: b.repairType,
          baseBand: a.band,
          group: "unflagged",
        });
      }
    }
    const linesUnknown = !a.linesKnown || laterMissing;
    const status = (event: boolean, unknown = false): Status =>
      event ? "over" : open ? "open" : unknown ? "unknown" : "under";
    statuses.push({
      "stated-revert": status(events.statedRevert),
      "stated-repair": status(events.statedRepair),
      "planned-follow-up": status(events.planned),
      "candidate-type": status(events.candidateType, linesUnknown),
      "candidate-fallback": status(events.candidateFallback, linesUnknown),
      "any-revision": status(events.revision, linesUnknown),
    });
    revisionShares.push(
      a.linesKnown && !open && a.totalAdded > 0
        ? revisionTouched / a.totalAdded
        : a.linesKnown && !open
          ? 0
          : null,
    );
  }

  const bandCells = new Map<Band, Record<OutcomeId, StatusCounts>>();
  const bandShares = new Map<Band, number[]>();
  for (const band of BANDS) bandCells.set(band, emptyStatusCounts());
  const overallCells = emptyStatusCounts();
  for (const [index, entry] of prepared.entries()) {
    const status = statuses[index] as Record<OutcomeId, Status>;
    addStatus(overallCells, status);
    addStatus(
      bandCells.get(entry.band) as Record<OutcomeId, StatusCounts>,
      status,
    );
    const share = revisionShares[index];
    if (share !== null && share !== undefined) {
      const list = bandShares.get(entry.band) ?? [];
      list.push(share);
      bandShares.set(entry.band, list);
    }
  }
  const makeBand = (
    band: Band,
    cells: Record<OutcomeId, StatusCounts>,
  ): BandRates => {
    const shares = bandShares.get(band) ?? [];
    return {
      band,
      den:
        cells["stated-revert"].over +
        cells["stated-revert"].under +
        cells["stated-revert"].open +
        cells["stated-revert"].unknown,
      rates: ratesOf(cells),
      revisionMedianShare: median(shares),
      revisionSharesCollected: shares.length,
    };
  };
  const bands = BANDS.map((band) =>
    makeBand(band, bandCells.get(band) as Record<OutcomeId, StatusCounts>),
  );
  const overall = makeBand("all", overallCells);

  const attrCells = new Map<
    string,
    {
      attribute: AttributeKey;
      value: string;
      band: Band;
      counts: Record<OutcomeId, StatusCounts>;
    }
  >();
  for (const [index, entry] of prepared.entries()) {
    const status = statuses[index] as Record<OutcomeId, Status>;
    for (const key of ATTRIBUTE_KEYS) {
      const value = attributeValue(entry.change.attributes, key);
      const cellKey = `${key}\0${value}\0${entry.band}`;
      let cell = attrCells.get(cellKey);
      if (!cell) {
        cell = {
          attribute: key,
          value,
          band: entry.band,
          counts: emptyStatusCounts(),
        };
        attrCells.set(cellKey, cell);
      }
      addStatus(cell.counts, status);
    }
  }
  const attributes: AttributeComparison[] = [...attrCells.values()]
    .map((cell) => ({
      attribute: cell.attribute,
      value: cell.value,
      band: cell.band,
      den:
        cell.counts["stated-revert"].over +
        cell.counts["stated-revert"].under +
        cell.counts["stated-revert"].open +
        cell.counts["stated-revert"].unknown,
      rates: ratesOf(cell.counts),
    }))
    .sort((x, y) => {
      const ak =
        ATTRIBUTE_KEYS.indexOf(x.attribute) -
        ATTRIBUTE_KEYS.indexOf(y.attribute);
      if (ak !== 0) return ak;
      if (x.value !== y.value) return x.value.localeCompare(y.value);
      return BANDS.indexOf(x.band) - BANDS.indexOf(y.band);
    });

  return { windowDays, bands, overall, attributes, pairs };
}

export function analyze(history: History, protocol: Protocol): Analysis {
  const { prepared, unmatched } = prepare(history, protocol);
  const removalIndex = new Map<string, number[]>();
  for (const entry of prepared) {
    if (!entry.linesKnown || entry.noRevision || entry.mechanical) continue;
    for (const [path, map] of entry.removedCounts)
      for (const key of map.keys()) {
        const indexKey = `${path}\0${key}`;
        const list = removalIndex.get(indexKey) ?? [];
        list.push(entry.order);
        removalIndex.set(indexKey, list);
      }
  }
  const missingLines = prepared.filter(
    (entry) => !entry.linesKnown && !entry.mechanical,
  );
  const revertsTo = new Map<string, PreparedChange[]>();
  const repairsTo = new Map<string, PreparedChange[]>();
  const plannedTo = new Map<string, PreparedChange[]>();
  const push = (
    map: Map<string, PreparedChange[]>,
    id: string | undefined,
    entry: PreparedChange,
  ) => {
    if (id === undefined) return;
    const list = map.get(id) ?? [];
    list.push(entry);
    map.set(id, list);
  };
  for (const entry of prepared) {
    push(revertsTo, entry.reverts, entry);
    push(repairsTo, entry.repairs, entry);
    push(plannedTo, entry.plannedFollowUp, entry);
  }
  const candidateEligible = prepared.filter(
    (entry) =>
      entry.repairType !== null &&
      !entry.mechanical &&
      !entry.noRevision &&
      entry.linesKnown &&
      entry.change.reverts === undefined &&
      entry.change.repairs === undefined &&
      entry.change.plannedFollowUp === undefined,
  );
  const windowLengths = [protocol.windowDays, protocol.secondWindowDays];
  const readings: Reading[] = [];
  const seen = new Set<number>();
  for (const days of windowLengths) {
    if (seen.has(days)) continue;
    seen.add(days);
    readings.push(
      computeReading(
        prepared,
        protocol,
        days,
        history.cut,
        removalIndex,
        missingLines,
        revertsTo,
        repairsTo,
        plannedTo,
        candidateEligible,
      ),
    );
  }
  return {
    readings,
    unmatched,
    changes: prepared.length,
  };
}
