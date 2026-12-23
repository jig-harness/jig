/**
 * Branch-level line provenance across first-parent history. Tracks which
 * earlier change introduced each surviving line at each path, follows lines
 * across pure and edited renames, aligns hunks in order so whitespace-only
 * edits neither inflate counts nor drop reorderings, and consumes lines
 * removed by mechanical changes without recording revisions for them.
 */
import type { Change, ChangeEdit, HunkEdit } from "./model.ts";

interface LineSlot {
  owner: number | null;
  key: bigint | null;
}

const EMPTY_SLOT: LineSlot = { owner: null, key: null };
const MAX_LCS_CELLS = 250_000;

export interface TracedChange {
  linesKnown: boolean;
  totalAdded: number;
  totalChanged: number;
  /** Number of substantive removed lines owned by each earlier change order. */
  matchesByBase: Map<number, number>;
}

interface AlignedPair {
  removedIndex: number;
  addedIndex: number;
}

function buildLcsTable(
  removed: readonly bigint[],
  added: readonly bigint[],
): Int32Array {
  const m = removed.length;
  const n = added.length;
  const width = n + 1;
  const dp = new Int32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--) {
    const ri = removed[i] as bigint;
    for (let j = n - 1; j >= 0; j--) {
      if (ri === added[j]) {
        dp[i * width + j] = (dp[(i + 1) * width + (j + 1)] as number) + 1;
        continue;
      }
      const down = dp[(i + 1) * width + j] as number;
      const right = dp[i * width + (j + 1)] as number;
      dp[i * width + j] = Math.max(down, right);
    }
  }
  return dp;
}

function lcsMatches(
  removed: readonly bigint[],
  added: readonly bigint[],
): AlignedPair[] {
  const dp = buildLcsTable(removed, added);
  const width = added.length + 1;
  const pairs: AlignedPair[] = [];
  let i = 0;
  let j = 0;
  while (i < removed.length && j < added.length) {
    if (removed[i] === added[j]) {
      pairs.push({ removedIndex: i, addedIndex: j });
      i++;
      j++;
      continue;
    }
    const down = dp[(i + 1) * width + j] as number;
    const right = dp[i * width + (j + 1)] as number;
    if (down >= right) i++;
    else j++;
  }
  return pairs;
}

/**
 * Align non-blank removed and added keys in order. Matched keys represent
 * whitespace-only (unchanged) lines; unmatched keys are substantive edits.
 */
export function alignKeysInOrder(
  removed: readonly bigint[],
  added: readonly bigint[],
): {
  removedToAdded: Map<number, number>;
  addedToRemoved: Map<number, number>;
} {
  const removedToAdded = new Map<number, number>();
  const addedToRemoved = new Map<number, number>();
  let prefix = 0;
  while (
    prefix < removed.length &&
    prefix < added.length &&
    removed[prefix] === added[prefix]
  ) {
    removedToAdded.set(prefix, prefix);
    addedToRemoved.set(prefix, prefix);
    prefix++;
  }
  let suffix = 0;
  const remLeft = removed.length - prefix;
  const addLeft = added.length - prefix;
  while (
    suffix < remLeft &&
    suffix < addLeft &&
    removed[removed.length - 1 - suffix] === added[added.length - 1 - suffix]
  ) {
    const ri = removed.length - 1 - suffix;
    const ai = added.length - 1 - suffix;
    removedToAdded.set(ri, ai);
    addedToRemoved.set(ai, ri);
    suffix++;
  }
  const midRemoved = removed.slice(prefix, removed.length - suffix);
  const midAdded = added.slice(prefix, added.length - suffix);
  if (
    midRemoved.length > 0 &&
    midAdded.length > 0 &&
    midRemoved.length * midAdded.length <= MAX_LCS_CELLS
  ) {
    for (const pair of lcsMatches(midRemoved, midAdded)) {
      const ri = prefix + pair.removedIndex;
      const ai = prefix + pair.addedIndex;
      removedToAdded.set(ri, ai);
      addedToRemoved.set(ai, ri);
    }
  }
  return { removedToAdded, addedToRemoved };
}

interface NonBlankEntry {
  rawIndex: number;
  key: bigint;
}

function nonBlankEntries(lines: readonly (bigint | null)[]): NonBlankEntry[] {
  const entries: NonBlankEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const key = lines[i];
    if (key !== null && key !== undefined) entries.push({ rawIndex: i, key });
  }
  return entries;
}

interface EditDelta {
  nextSlots: LineSlot[];
  addedCount: number;
  removedCount: number;
}

function recordMatch(
  matches: Map<number, number>,
  owner: number | null,
  mechanical: boolean,
): void {
  if (owner === null || mechanical) return;
  matches.set(owner, (matches.get(owner) ?? 0) + 1);
}

function applySingleHunk(
  removedSlots: readonly LineSlot[],
  hunk: HunkEdit,
  order: number,
  mechanical: boolean,
  matches: Map<number, number>,
): { slots: LineSlot[]; addedCount: number; removedCount: number } {
  const remEntries = nonBlankEntries(hunk.removed);
  const addEntries = nonBlankEntries(hunk.added);
  const { removedToAdded, addedToRemoved } = alignKeysInOrder(
    remEntries.map((e) => e.key),
    addEntries.map((e) => e.key),
  );
  let removedCount = 0;
  for (let i = 0; i < remEntries.length; i++) {
    if (removedToAdded.has(i)) continue;
    removedCount++;
    const slot = removedSlots[(remEntries[i] as NonBlankEntry).rawIndex];
    recordMatch(matches, slot?.owner ?? null, mechanical);
  }
  const keptOwners = new Map<number, number | null>();
  for (const [ai, ri] of addedToRemoved) {
    const rawIdx = (remEntries[ri] as NonBlankEntry).rawIndex;
    keptOwners.set(
      (addEntries[ai] as NonBlankEntry).rawIndex,
      removedSlots[rawIdx]?.owner ?? null,
    );
  }
  const slots: LineSlot[] = [];
  let addedCount = 0;
  for (let j = 0; j < hunk.added.length; j++) {
    const key = hunk.added[j] ?? null;
    if (key === null) {
      slots.push(EMPTY_SLOT);
      continue;
    }
    if (keptOwners.has(j)) {
      slots.push({ owner: keptOwners.get(j) ?? null, key });
      continue;
    }
    addedCount++;
    slots.push({ owner: mechanical ? null : order, key });
  }
  return { slots, addedCount, removedCount };
}

function applyHunks(
  oldSlots: readonly LineSlot[],
  hunks: readonly HunkEdit[],
  order: number,
  mechanical: boolean,
  matches: Map<number, number>,
): EditDelta {
  if (hunks.length === 0)
    return { nextSlots: [...oldSlots], addedCount: 0, removedCount: 0 };
  const nextSlots: LineSlot[] = [];
  let cursor = 0;
  let addedCount = 0;
  let removedCount = 0;
  for (const hunk of hunks) {
    const start = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    while (cursor < start) {
      nextSlots.push(oldSlots[cursor] ?? EMPTY_SLOT);
      cursor++;
    }
    const removedSlots: LineSlot[] = [];
    for (let k = 0; k < hunk.oldCount; k++) {
      removedSlots.push(oldSlots[cursor] ?? EMPTY_SLOT);
      cursor++;
    }
    const delta = applySingleHunk(
      removedSlots,
      hunk,
      order,
      mechanical,
      matches,
    );
    nextSlots.push(...delta.slots);
    addedCount += delta.addedCount;
    removedCount += delta.removedCount;
  }
  while (cursor < oldSlots.length) {
    nextSlots.push(oldSlots[cursor] as LineSlot);
    cursor++;
  }
  return { nextSlots, addedCount, removedCount };
}

function consumeOneMatchingSlot(slots: LineSlot[], key: bigint): number | null {
  for (let i = slots.length - 1; i >= 0; i--) {
    if ((slots[i] as LineSlot).key === key) {
      const removed = slots.splice(i, 1)[0] as LineSlot;
      return removed.owner;
    }
  }
  return null;
}

function applyPositionless(
  oldSlots: readonly LineSlot[],
  edit: ChangeEdit,
  order: number,
  mechanical: boolean,
  matches: Map<number, number>,
): EditDelta {
  const { removedToAdded, addedToRemoved } = alignKeysInOrder(
    edit.removed,
    edit.added,
  );
  const nextSlots = [...oldSlots];
  let removedCount = 0;
  let addedCount = 0;
  for (let i = 0; i < edit.removed.length; i++) {
    if (removedToAdded.has(i)) continue;
    removedCount++;
    const owner = consumeOneMatchingSlot(nextSlots, edit.removed[i] as bigint);
    recordMatch(matches, owner, mechanical);
  }
  for (let j = 0; j < edit.added.length; j++) {
    if (addedToRemoved.has(j)) continue;
    addedCount++;
    nextSlots.push({
      owner: mechanical ? null : order,
      key: edit.added[j] as bigint,
    });
  }
  return { nextSlots, addedCount, removedCount };
}

function applyFileEdit(
  files: Map<string, LineSlot[]>,
  edit: ChangeEdit,
  order: number,
  mechanical: boolean,
  isExcluded: (path: string) => boolean,
  matches: Map<number, number>,
): { addedCount: number; removedCount: number } {
  const srcPath = edit.oldPath ?? edit.path;
  const srcExcluded = isExcluded(srcPath);
  const dstExcluded = isExcluded(edit.path);
  if (srcExcluded && dstExcluded) return { addedCount: 0, removedCount: 0 };
  if (!srcExcluded && dstExcluded) {
    if (edit.oldPath !== undefined) files.delete(srcPath);
    return { addedCount: 0, removedCount: 0 };
  }
  const oldSlots = srcExcluded ? [] : (files.get(srcPath) ?? []);
  const delta =
    edit.hunks !== undefined
      ? applyHunks(oldSlots, edit.hunks, order, mechanical, matches)
      : applyPositionless(oldSlots, edit, order, mechanical, matches);
  if (edit.oldPath !== undefined && edit.oldPath !== edit.path)
    files.delete(edit.oldPath);
  if (edit.deleted) files.delete(edit.path);
  else files.set(edit.path, delta.nextSlots);
  return { addedCount: delta.addedCount, removedCount: delta.removedCount };
}

/**
 * Trace every change along first-parent order, updating per-file line
 * ownership and counting substantive additions, removals, and overlaps.
 */
export function traceHistory(
  changes: readonly Change[],
  isExcluded: (path: string) => boolean,
  mechanicalFlags: readonly boolean[],
): TracedChange[] {
  const files = new Map<string, LineSlot[]>();
  const traced: TracedChange[] = [];
  for (let order = 0; order < changes.length; order++) {
    const change = changes[order] as Change;
    const mechanical = mechanicalFlags[order] ?? false;
    if (change.edits === undefined) {
      // The uncollected change may have shifted or renamed any tracked file.
      // Keep matches already observed and rebuild ownership from known edits.
      files.clear();
      traced.push({
        linesKnown: false,
        totalAdded: 0,
        totalChanged: 0,
        matchesByBase: new Map(),
      });
      continue;
    }
    const matchesByBase = new Map<number, number>();
    let added = 0;
    let removed = 0;
    for (const fileEdit of change.edits) {
      const counts = applyFileEdit(
        files,
        fileEdit,
        order,
        mechanical,
        isExcluded,
        matchesByBase,
      );
      added += counts.addedCount;
      removed += counts.removedCount;
    }
    traced.push({
      linesKnown: true,
      totalAdded: mechanical ? 0 : added,
      totalChanged: added + removed,
      matchesByBase,
    });
  }
  return traced;
}
