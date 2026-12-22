// Scope: the ranges of a source this reader knows it never sent, and what has
// since repaired them. Pure: the poller saves the result with its checkpoint.
import type { Cursor } from "./checkpoint.ts";

/** A part of the source that is missing from what was sent. */
export interface Gap {
  id: string;
  /** A `missing-page` is a range of pages, an `incomplete-scan` a whole scan. */
  reason: "missing-page" | "incomplete-scan";
  /** The cursor that reads the first missing page. */
  from: Cursor;
  /** The cursor after the last missing page, or null for the source's end. */
  to: Cursor;
  recordedAtMs: number;
  /** When a repair last read it and the page was still missing. */
  triedAtMs?: number;
}

/** What closed a gap, or the part of one that has been read so far. */
export interface GapRepair extends Omit<Gap, "id" | "triedAtMs"> {
  gapId: string;
  repairedAtMs: number;
  /** The credential that made the repair read. */
  repairedBy: string;
  method: "range-read" | "complete-scan";
}

export interface GapLog {
  /** In source order, oldest first. */
  gaps: Gap[];
  /** The newest repairs, oldest first. */
  repairs: GapRepair[];
}

/** One settled page of a repair: acknowledged, refused for good, or empty. */
export interface RepairPage {
  nextCursor: Cursor;
  /** The page reaches the end of the range it was read for. */
  done: boolean;
  /** The source still could not supply the whole page. */
  gap: boolean;
}

export type RepairedBy = Pick<GapRepair, "repairedAtMs" | "repairedBy">;

// Cursors can be long. Both bounds leave room for a whole saved request in the
// checkpoint.
const maxGapBytes = 384 * 1024;
const maxRepairBytes = 128 * 1024;

function fits(value: unknown, bytes: number): boolean {
  return Buffer.byteLength(JSON.stringify(value)) <= bytes;
}

/** Join the newest gaps when there is no room to keep them apart. The range
 * between them is read again, and nothing missing is forgotten. */
function boundGaps(gaps: readonly Gap[]): Gap[] {
  const kept = [...gaps];
  while (kept.length > 1 && !fits(kept, maxGapBytes)) {
    const last = kept.pop();
    const before = kept.pop();
    if (last && before) kept.push({ ...before, to: last.to });
  }
  return kept;
}

function boundRepairs(repairs: readonly GapRepair[]): GapRepair[] {
  const kept = [...repairs];
  while (kept.length > 1 && !fits(kept, maxRepairBytes)) kept.shift();
  return kept;
}

/** Add what an ordinary read just missed. */
export function recordGap(
  { gaps, repairs }: GapLog,
  gap: Omit<Gap, "id">,
): GapLog {
  const last = gaps.at(-1);
  // A gap that runs to the source's end already holds everything after it.
  if (last?.to === null) return { gaps, repairs };
  const next =
    last && last.to === gap.from
      ? [...gaps.slice(0, -1), { ...last, to: gap.to }]
      : [...gaps, { ...gap, id: crypto.randomUUID() }];
  return { gaps: boundGaps(next), repairs };
}

/** The gap to read next: the one whose last failed repair is longest ago, so
 * that ranges nobody can supply do not use up every run. */
export function nextGap(
  gaps: readonly Gap[],
  skipped: ReadonlySet<string>,
): Gap | undefined {
  return gaps
    .filter(({ id }) => !skipped.has(id))
    .toSorted((a, b) => (a.triedAtMs ?? 0) - (b.triedAtMs ?? 0))[0];
}

/** Pages of one gap that follow each other are one repair. */
function addRepair(
  repairs: readonly GapRepair[],
  repair: GapRepair,
): GapRepair[] {
  const last = repairs.at(-1);
  return boundRepairs(
    last?.gapId === repair.gapId && last.to === repair.from
      ? [...repairs.slice(0, -1), { ...repair, from: last.from }]
      : [...repairs, repair],
  );
}

/** Take one settled page out of a gap. What the page did not cover stays
 * recorded, and `missed` names the part this read could not supply. */
export function coverGap(
  { gaps, repairs }: GapLog,
  gapId: string,
  page: RepairPage,
  by: RepairedBy,
): { log: GapLog; missed?: string } {
  const at = gaps.findIndex(({ id }) => id === gapId);
  const gap = gaps[at];
  if (!gap) return { log: { gaps, repairs } };
  const ends = page.done || page.nextCursor === gap.to;
  const rest = ends ? [] : [{ ...gap, from: page.nextCursor }];
  const replace = (parts: readonly Gap[]) =>
    boundGaps([...gaps.slice(0, at), ...parts, ...gaps.slice(at + 1)]);
  if (page.gap) {
    const id = ends ? gap.id : crypto.randomUUID();
    const missing = {
      ...gap,
      id,
      to: ends ? gap.to : page.nextCursor,
      triedAtMs: by.repairedAtMs,
    };
    return { log: { gaps: replace([missing, ...rest]), repairs }, missed: id };
  }
  const { id: _id, triedAtMs: _tried, ...range } = gap;
  const repaired = addRepair(repairs, {
    ...range,
    to: ends ? gap.to : page.nextCursor,
    gapId,
    ...by,
    method: "range-read",
  });
  return { log: { gaps: replace(rest), repairs: repaired } };
}

/** A complete scan answers for every scan that did not finish. */
export function coverScans({ gaps, repairs }: GapLog, by: RepairedBy): GapLog {
  const repaired = gaps.map(
    ({ id, triedAtMs: _tried, ...range }): GapRepair => ({
      ...range,
      gapId: id,
      ...by,
      method: "complete-scan",
    }),
  );
  return { gaps: [], repairs: boundRepairs([...repairs, ...repaired]) };
}
