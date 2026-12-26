/**
 * The pool a proposal reads, and its labelling gaps: the issues matching the
 * anchor that lack a priority or a size, so no batch takes them until a
 * person sets what they lack.
 *
 * Where the policy reads facets (`policy.facets`), the pool is read by the
 * size facet's batchable values and the gaps by the facets an issue lacks,
 * wherever the tracker keeps them. Otherwise the pool is read by the
 * batchable size labels, and the gaps by the absence of every size label,
 * which only `work_batch.sizes` can tell from a size too large to batch.
 * Either way, an issue in the pool with no priority is unranked: it is left
 * out (the `no-priority` reason) and listed here, never batched as the
 * least urgent.
 */

import { withScreenCoverage } from "../../../shared/facet-screens.ts";
import { JIRA_TIMEOUT_MS } from "../../../shared/tracker/jira/transport.ts";
import { Defect, swallow } from "../../../../../../plugin/shared/errors.ts";
import { carriedLabel } from "../../../../../../plugin/shared/pr-labels/projection.ts";
import { currentMs } from "../../../../../../plugin/shared/time.ts";
import type {
  PoolIssue,
  Tracker,
} from "../../../../../../plugin/shared/tracker/port.ts";
import {
  areaShapedLabels,
  batchableSizeOf,
  type Excluded,
  isKnownAreaOrTaxonomyLabel,
  sanitizeForDisplay,
  soloFlagOf,
} from "./eligibility.ts";
import type { BatchPolicy } from "./policy.ts";

/** A facet a labelling gap lacks. */
export type GapFacet = "priority" | "size";

/**
 * An issue matching the anchor that lacks a priority or a size. Kept apart
 * from `excluded`: an issue with no size was never in the pool to be held
 * back out of, and one with no priority is held back only until it gets one,
 * so an identifier that moved between the two lists would read as a change
 * in the batch.
 */
export interface LabellingGap {
  identifier: string;
  title: string;
  url: string | null;
  labels: string[];
  /** What it lacks. */
  missing: GapFacet[];
  /** It is an epic (`PoolIssue.isEpic`), which a batch never takes. */
  isEpic: boolean;
}

/** Whether an issue carries no size; an epic needs none. */
function lacksSize(issue: PoolIssue, policy: BatchPolicy): boolean {
  if (issue.isEpic) return false;
  return policy.facets
    ? issue.size === null
    : !issue.labels.some(
        (l) => carriedLabel(policy.knownSizes, l) !== undefined,
      );
}

/** The facets an issue lacks, and only when setting them could batch it. */
function missingOf(issue: PoolIssue, policy: BatchPolicy): GapFacet[] {
  if (policy.facets && issue.unavailableFacets?.includes("size")) return [];
  const missing: GapFacet[] = [];
  if (issue.priority === 0) missing.push("priority");
  if (lacksSize(issue, policy)) missing.push("size");
  // A priority alone cannot bring an issue too large to batch into the pool.
  if (!missing.includes("size") && batchableSizeOf(issue, policy) === null)
    return [];
  return missing;
}

/** Whether an issue labelled for another repository is that repository's gap. */
function otherRepository(issue: PoolIssue, policy: BatchPolicy): boolean {
  if (policy.repoLabel === null) return false;
  const repos = issue.labels.filter(
    (l) => carriedLabel(policy.repoLabels, l) !== undefined,
  );
  return !(
    repos.length === 0 ||
    (repos.length === 1 && carriedLabel(repos, policy.repoLabel) !== undefined)
  );
}

/**
 * Turn the gap read, and the pool's issues held back for no priority, into
 * reportable rows. What each lacks is re-checked here rather than trusted to
 * the tracker's filter, and an issue whose labels came back truncated cannot
 * be said to lack anything: it is counted, for a warning, since no other list
 * can report it. An issue labelled for another repository is that
 * repository's gap, not this one's.
 */
export function toLabellingGaps(
  read: readonly PoolIssue[],
  unranked: readonly PoolIssue[],
  policy: BatchPolicy,
): { gaps: LabellingGap[]; unreadable: number } {
  const readable = read.filter((i) => i.truncated.length === 0);
  const seen = new Set<string>();
  const gaps: LabellingGap[] = [];
  for (const i of [...readable, ...unranked]) {
    if (seen.has(i.identifier) || otherRepository(i, policy)) continue;
    const missing = missingOf(i, policy);
    if (missing.length === 0) continue;
    seen.add(i.identifier);
    gaps.push({
      identifier: i.identifier,
      title: i.title,
      url: i.url,
      labels: [...i.labels],
      missing,
      isEpic: i.isEpic,
    });
  }
  gaps.sort((a, b) =>
    a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0,
  );
  return { gaps, unreadable: read.length - readable.length };
}

/** The pool's issues held back only for having no priority. */
export function unrankedOf(
  pool: readonly PoolIssue[],
  excluded: readonly Excluded[],
): PoolIssue[] {
  const keys = new Set(
    excluded
      .filter((e) => e.reason.kind === "no-priority")
      .map((e) => e.identifier),
  );
  return pool.filter((i) => keys.has(i.identifier));
}

/**
 * Read the pool and the issues it cannot hold. The gap read is diagnostic:
 * its failure degrades the run with a warning, never discards a pool that
 * was already read.
 */
export async function readPool(
  tracker: Tracker,
  poolLabels: string[],
  policy: BatchPolicy,
  warnings: string[],
  allowance = batchScreenAllowance(),
): Promise<{ issues: PoolIssue[]; sizeGaps: PoolIssue[] }> {
  const issues = await tracker.openIssues(
    policy.facets
      ? {
          withSomeOf: [poolLabels],
          facets: { oneOf: { size: policy.batchSizes } },
        }
      : { withSomeOf: [poolLabels, policy.batchSizes] },
  );
  if (!policy.facets && policy.sizes === null) {
    warnings.push(
      "labelling gaps with no size are not reported: without work_batch.sizes an issue with no size label cannot be told from one too large to batch",
    );
    return { issues, sizeGaps: [] };
  }
  try {
    const sizeGaps = await tracker.openIssues(
      policy.facets
        ? {
            withSomeOf: [poolLabels],
            facets: { missing: ["priority", "size"] },
          }
        : { withSomeOf: [poolLabels], withNoneOf: policy.sizes ?? [] },
    );
    return {
      issues,
      sizeGaps: await batchScreens(
        tracker,
        policy,
        sizeGaps,
        allowance,
        warnings,
      ),
    };
  } catch (err) {
    if (err instanceof Defect) throw err;
    warnings.push(
      `the labelling-gap read failed (${err instanceof Error ? err.message : String(err)}); gaps are not reported, so an area that looks drained may still hold issues with no ${policy.facets ? "priority or no " : ""}size`,
    );
    return { issues, sizeGaps: [] };
  }
}

const show = (labels: readonly string[]) =>
  labels.map(sanitizeForDisplay).join(", ");

/**
 * What a gap's labels already say will hold it back once it has what it
 * lacks. Only blockers the issue itself shows: its labels, and an epic
 * issue type when the adapter reports one. An epic with neither shows as a
 * bare row, so a bare row means "no known blocker", not "batchable".
 */
function gapBlockers(gap: LabellingGap, policy: BatchPolicy): string[] {
  const { labels } = gap;
  const epicLabel = labels.find(
    (l) => l.trim().toLowerCase() === policy.epicLabel.trim().toLowerCase(),
  );
  return [
    ...new Set([
      ...labels.filter((l) => soloFlagOf([l], policy) !== null),
      ...(epicLabel !== undefined
        ? [epicLabel]
        : gap.isEpic
          ? ["an epic by issue type"]
          : []),
      ...areaShapedLabels(labels, policy).filter(
        (l) => !isKnownAreaOrTaxonomyLabel(l, policy),
      ),
    ]),
  ];
}

/** The table's labelling-gap lines. */
export function gapLines(
  gaps: readonly LabellingGap[],
  policy: BatchPolicy,
): string[] {
  if (gaps.length === 0) return [];
  return [
    "",
    "Labelling gaps (no priority or no size, so never batched; set what each lacks and re-run, which decides whether it is batchable):",
    ...gaps.map((g) => {
      const blockers = gapBlockers(g, policy);
      const suffix = blockers.length > 0 ? `  [also: ${show(blockers)}]` : "";
      return `  ${sanitizeForDisplay(g.identifier)}  ${sanitizeForDisplay(g.title)}  (no ${g.missing.join(", no ")})${suffix}`;
    }),
  ];
}

/**
 * All screen checks in one proposal share one tracker request allowance. Only
 * time spent checking screens counts, so a slow read between checks leaves it.
 */
export function batchScreenAllowance(total = JIRA_TIMEOUT_MS) {
  let left = total;
  return async <T>(check: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const signal = AbortSignal.timeout(left);
    const started = currentMs();
    try {
      return await check(signal);
    } finally {
      left = Math.max(0, left - (currentMs() - started));
    }
  };
}
export type BatchScreenAllowance = ReturnType<typeof batchScreenAllowance>;

function screenCheckWarning(
  failed: ReadonlyArray<{ identifier: string; message: string }>,
): string {
  const shown = failed
    .slice(0, 5)
    .map((f) => sanitizeForDisplay(f.identifier))
    .join(", ");
  const more = failed.length > 5 ? ` and ${failed.length - 5} more` : "";
  const reasons = [
    ...new Set(
      failed.map(
        (f) => sanitizeForDisplay(f.message).trim() || "unknown error",
      ),
    ),
  ];
  const detail =
    reasons.length <= 2
      ? reasons.join("; ")
      : `${reasons.slice(0, 2).join("; ")}; and ${reasons.length - 2} more error(s)`;
  const noun =
    failed.length === 1 ? "its edit screen offers" : "their edit screens offer";
  return `screen check failed for ${shown}${more} (${detail}); whether ${noun} size is unknown`;
}

/** Check only the fields whose absence can lead to advice about batching. */
export async function batchScreens(
  tracker: Tracker,
  policy: BatchPolicy,
  issues: PoolIssue[],
  allowance: BatchScreenAllowance,
  warnings?: string[],
): Promise<PoolIssue[]> {
  if (!policy.facets || !tracker.unavailableFacets) return issues;
  const failed: Array<{ identifier: string; message: string }> = [];
  const checked = await allowance(async (signal) => {
    const out: PoolIssue[] = [];
    for (const issue of issues) {
      try {
        out.push(await withScreenCoverage(tracker, issue, signal, ["size"]));
      } catch (err) {
        if (err instanceof Defect) throw err;
        swallow(err, `work-batch screen check failed for ${issue.identifier}`);
        failed.push({
          identifier: issue.identifier,
          message: err instanceof Error ? err.message : String(err),
        });
        out.push(issue);
      }
    }
    return out;
  });
  if (failed.length > 0 && warnings !== undefined)
    warnings.push(screenCheckWarning(failed));
  return checked;
}

/** A seed or fixed member may be outside the sized pool. */
export async function batchIssue(
  tracker: Tracker,
  policy: BatchPolicy,
  key: string,
  allowance: BatchScreenAllowance,
) {
  const issue = await tracker.poolIssue(key);
  return issue && policy.facets
    ? allowance((signal) =>
        withScreenCoverage(tracker, issue, signal, ["size"]),
      )
    : issue;
}
