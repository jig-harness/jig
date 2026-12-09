/**
 * Pure footprint awareness for work-batch grouping (`queue-batch.ts`).
 *
 * - **In-flight isolation.** Each batch candidate is classified against the
 *   work already in flight (`clean`, `overlap`, `bound`, `unknown`), using
 *   overlap's own evaluation (`overlap.ts`). Only candidates in the same
 *   bucket join one batch, so an item overlapping an open pull request, over
 *   `max_per_file`, or lacking a footprint never drags a clean sibling down a
 *   tier or exposes it to an unknown-footprint serialized hold.
 * - **Sibling affinity.** When an area holds more fitting items than fit in
 *   the point budget or item limit, candidates after the group's lead are
 *   preferred by direct shared file, then shared directory, then the lead's
 *   epic, breaking ties by the input's priority order.
 */
import type { QueueIssue } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import {
  canonical,
  evaluate,
  type Footprint,
  type InFlight,
  type OverlapModel,
  UNKNOWN_FOOTPRINT,
} from "./overlap.ts";
import type { WantedItem } from "./types.ts";

/** The overlap facts batch grouping reads for one repository's tick. */
export interface BatchFootprintContext {
  /** Each item's footprint, by key; absent means unknown. */
  footprints: ReadonlyMap<string, Footprint>;
  /** Work already in flight (open pull requests and running or claimed pickups outside the candidates). */
  inFlight: readonly InFlight[];
  /** Overlap model (rates, area globs, ignored/generated globs, settings). */
  model: OverlapModel;
}

/** In-flight compatibility bucket: only candidates in the same bucket share a batch. */
export type InFlightBucket = "clean" | "overlap" | "bound" | "unknown";

/** Combine footprints for a growing batch: union of known files, directories, and areas. */
export function mergeFootprints(a: Footprint, b: Footprint): Footprint {
  if (!a.known && !b.known) return UNKNOWN_FOOTPRINT;
  if (!a.known) return { ...b, incomplete: true };
  if (!b.known) return { ...a, incomplete: true };
  return {
    known: true,
    files: [...new Set([...a.files, ...b.files])],
    dirs: [...new Set([...a.dirs, ...b.dirs])],
    areas: [...new Set([...a.areas, ...b.areas])],
    ...(a.incomplete === true || b.incomplete === true
      ? { incomplete: true }
      : {}),
  };
}

/** Classify one candidate against work already in flight. */
export function inFlightBucket(
  key: string,
  ctx: BatchFootprintContext,
): InFlightBucket {
  const fp = ctx.footprints.get(key) ?? UNKNOWN_FOOTPRINT;
  if (!fp.known) return "unknown";
  const ev = evaluate(fp, ctx.inFlight, ctx.model);
  if (ev.bound !== null) return "bound";
  return ev.cost > 0 ? "overlap" : "clean";
}

/** The epic key a wanted item belongs to, if any: the epic the served walk recorded, else its direct parent. */
export function epicOf(item: WantedItem | undefined): string | undefined {
  // `WantedItem.queueIssue` is declared as the narrower `PoolIssue`, but the
  // served walk stores the tracker's `QueueIssue` read there; only its `parent`
  // is read here, and the value carries it.
  const issue = item?.queueIssue as QueueIssue | undefined;
  return (
    item?.ancestorEpic ??
    item?.factoryAncestor ??
    issue?.parent?.issue.identifier
  );
}

/** The non-empty parent directory (ending in `/`) of a repository-relative file path, or `null` for a root file. */
function parentDir(path: string): string | null {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash + 1) : null;
}

/** Whether `dirs` contains a directory that holds any path in `files` or `dirs`. */
function dirsHoldAny(
  dirs: readonly string[],
  files: readonly string[],
  otherDirs: readonly string[],
): boolean {
  return dirs.some(
    (d) =>
      files.some((f) => f.startsWith(d)) ||
      otherDirs.some((o) => o.startsWith(d)),
  );
}

/** Whether two canonical footprints share a directory or contain files in the same non-root directory. */
function sharesDirectory(a: Footprint, b: Footprint): boolean {
  if (
    dirsHoldAny(a.dirs, b.files, b.dirs) ||
    dirsHoldAny(b.dirs, a.files, a.dirs)
  )
    return true;
  const dirsA = new Set(
    a.files.map(parentDir).filter((d): d is string => d !== null),
  );
  if (dirsA.size === 0) return false;
  return b.files.some((f) => {
    const dir = parentDir(f);
    return dir !== null && dirsA.has(dir);
  });
}

/**
 * Affinity between a batch's accumulated footprint and the lead's epic, and a
 * candidate sibling: shared canonical file (6), shared directory (4), same epic
 * (2, or +1 tie-breaker on top of file/directory overlap), otherwise 0 (rank
 * order decides). The footprint accumulates across the batch; the epic stays
 * the lead's, so only a sibling sharing the lead's epic scores it.
 */
export function siblingAffinity(
  batchFp: Footprint,
  batchEpic: string | undefined,
  candidateFp: Footprint,
  candidateEpic: string | undefined,
  model?: OverlapModel,
): number {
  const sameEpic =
    batchEpic !== undefined &&
    candidateEpic !== undefined &&
    batchEpic === candidateEpic;
  if (model !== undefined && batchFp.known && candidateFp.known) {
    const a = canonical(batchFp, model);
    const b = canonical(candidateFp, model);
    const filesB = new Set(b.files);
    if (a.files.some((f) => filesB.has(f))) return sameEpic ? 7 : 6;
    if (sharesDirectory(a, b)) return sameEpic ? 5 : 4;
  }
  return sameEpic ? 2 : 0;
}
