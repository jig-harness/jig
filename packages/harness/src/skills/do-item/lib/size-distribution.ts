/**
 * The authored size of merged pull requests, grouped by their issue's size
 * and kind of work, for choosing `pull_requests.size_budget` and
 * `pull_requests.size_ranges` from the repository's own history.
 */
import type { SizeRange } from "../../../../../../plugin/shared/drive/size-budget.ts";

/** The sizes an issue can carry, shallowest first. */
const ISSUE_SIZES = ["xs", "small", "medium", "large", "xl"] as const;

const SIZE_ORDER = new Map<string, number>(
  ISSUE_SIZES.map((s, i) => [s, i] as const),
);
const UNSIZED = "unsized";
const UNKNOWN_WORK = "unknown";

/** One merged pull request: its authored changed lines and its issue's size and work type. */
export interface MergedSample {
  pr: number;
  lines: number;
  issueSize: string | null;
  workType: string | null;
}

/** One row of the distribution: a group of merged pull requests and its authored size. */
export interface SizeGroup {
  size: string;
  workType: string;
  count: number;
  min: number;
  p25: number;
  median: number;
  p75: number;
  p90: number;
  max: number;
  /** Pull requests whose authored size is over `budget`. */
  over: number;
  /** Share of the group over `budget`, from 0 to 1; `null` without a budget. */
  shareOver: number | null;
}

export interface SizeDistribution {
  /** The budget the share is taken against, or `null`. */
  budget: number | null;
  total: number;
  /** The overall row (size `all`, work type `all`), after the groups. */
  overall: SizeGroup;
  /** By issue size (shallowest first, then unsized) and kind of work. */
  groups: SizeGroup[];
}

/** The nearest-rank percentile of ascending `sorted` values. */
function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const clamped = Math.max(0, Math.min(1, p));
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(clamped * sorted.length) - 1),
  );
  return sorted[index] as number;
}

function median(sorted: readonly number[]): number {
  if (sorted.length === 0) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : Math.round(
        ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2,
      );
}

function group(
  size: string,
  workType: string,
  samples: readonly MergedSample[],
  budget: number | null,
): SizeGroup {
  const lines = samples.map((s) => s.lines).sort((a, b) => a - b);
  const over =
    budget === null ? 0 : samples.filter((s) => s.lines > budget).length;
  return {
    size,
    workType,
    count: samples.length,
    min: lines[0] ?? 0,
    p25: percentile(lines, 0.25),
    median: median(lines),
    p75: percentile(lines, 0.75),
    p90: percentile(lines, 0.9),
    max: lines[lines.length - 1] ?? 0,
    over,
    shareOver:
      budget === null || samples.length === 0 ? null : over / samples.length,
  };
}

const sizeKey = (s: string | null): string => {
  const v = (s ?? "").trim().toLowerCase();
  return v === "" ? UNSIZED : v;
};

const workKey = (w: string | null): string => {
  const v = (w ?? "").trim().toLowerCase();
  return v === "" ? UNKNOWN_WORK : v;
};

/** Group samples by issue size and kind of work, with the overall row and share over `budget`. */
export function summarize(
  samples: readonly MergedSample[],
  budget: number | null,
): SizeDistribution {
  const buckets = new Map<string, MergedSample[]>();
  for (const sample of samples) {
    const key = `${sizeKey(sample.issueSize)}\0${workKey(sample.workType)}`;
    const list = buckets.get(key);
    if (list === undefined) buckets.set(key, [sample]);
    else list.push(sample);
  }
  const groups = [...buckets.entries()]
    .map(([key, list]) => {
      const [size = UNSIZED, workType = UNKNOWN_WORK] = key.split("\0");
      return group(size, workType, list, budget);
    })
    .sort((a, b) => {
      const sa = SIZE_ORDER.get(a.size) ?? ISSUE_SIZES.length;
      const sb = SIZE_ORDER.get(b.size) ?? ISSUE_SIZES.length;
      if (sa !== sb) return sa - sb;
      if (a.size !== b.size) return a.size.localeCompare(b.size);
      return a.workType.localeCompare(b.workType);
    });
  return {
    budget,
    total: samples.length,
    overall: group("all", "all", samples, budget),
    groups,
  };
}

/**
 * The expected changed-line range of each issue size, from the interquartile
 * range (25th to 75th percentile) of the merged pull requests of that size.
 * A size with no merged pull request is left out.
 */
export function rangesFrom(samples: readonly MergedSample[]): SizeRange[] {
  const bySize = new Map<string, number[]>();
  for (const sample of samples) {
    const key = sizeKey(sample.issueSize);
    if (key === UNSIZED) continue;
    const list = bySize.get(key);
    if (list === undefined) bySize.set(key, [sample.lines]);
    else list.push(sample.lines);
  }
  return [...bySize.entries()]
    .map(([size, lines]) => {
      const sorted = [...lines].sort((a, b) => a - b);
      return {
        size,
        min: percentile(sorted, 0.25),
        max: percentile(sorted, 0.75),
      };
    })
    .sort((a, b) => {
      const sa = SIZE_ORDER.get(a.size) ?? ISSUE_SIZES.length;
      const sb = SIZE_ORDER.get(b.size) ?? ISSUE_SIZES.length;
      return sa !== sb ? sa - sb : a.size.localeCompare(b.size);
    });
}

function percent(share: number | null): string {
  return share === null ? "—" : `${(share * 100).toFixed(1)}%`;
}

/** The distribution as a table and its share over the budget. */
export function formatDistribution(report: SizeDistribution): string {
  const lines: string[] = [];
  lines.push(
    `# Authored size of ${report.total} merged pull requests${report.budget === null ? "" : ` (share over ${report.budget})`}`,
  );
  lines.push(
    "| Issue size | Kind of work | PRs | p25 | Median | p75 | p90 | Max | Over | Share over |",
  );
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const g of [...report.groups, report.overall]) {
    lines.push(
      `| ${g.size} | ${g.workType} | ${g.count} | ${g.p25} | ${g.median} | ${g.p75} | ${g.p90} | ${g.max} | ${g.over} | ${percent(g.shareOver)} |`,
    );
  }
  return lines.join("\n");
}

/** The `pull_requests.size_ranges` rows ready to paste into `.config/jig.yaml`. */
export function formatRangesYaml(ranges: readonly SizeRange[]): string {
  if (ranges.length === 0) return "  size_ranges: []";
  return [
    "  size_ranges:",
    ...ranges.map(
      (r) => `    - { size: ${r.size}, min: ${r.min}, max: ${r.max} }`,
    ),
  ].join("\n");
}

/** The size facet a set of issue labels names, or `null`. */
export function sizeFromLabels(labels: readonly string[]): string | null {
  for (const label of labels) {
    const v = label.trim().toLowerCase();
    if ((ISSUE_SIZES as readonly string[]).includes(v)) return v;
    if (v.startsWith("size:")) {
      const size = v.slice(5).trim();
      if ((ISSUE_SIZES as readonly string[]).includes(size)) return size;
    }
  }
  return null;
}

function workTypeIn(
  value: string,
  map: Readonly<Record<string, readonly string[]>>,
): string | null {
  const folded = value.trim().toLowerCase();
  for (const [work, names] of Object.entries(map))
    if (
      work.toLowerCase() === folded ||
      names.some((x) => x.toLowerCase() === folded)
    )
      return work;
  return null;
}

function workTypeOfLabels(
  labels: readonly string[],
  map: Readonly<Record<string, readonly string[]>>,
): string | null {
  for (const label of labels) {
    const found = workTypeIn(label, map);
    if (found !== null) return found;
  }
  return null;
}

/**
 * The work type an issue's labels or native type name under
 * `issue_tracker.types` (`{ bug: [bug], feature: [feature], task: [docs] }`).
 */
export function workTypeFrom(
  labels: readonly string[],
  nativeType: string | null,
  types: Readonly<Record<string, readonly string[]>> | null,
): string | null {
  const map: Record<string, readonly string[]> = types ?? {
    bug: ["bug"],
    feature: ["feature", "improvement"],
    task: ["task", "docs", "chore", "infra"],
  };
  if (nativeType !== null && nativeType.trim() !== "")
    return workTypeIn(nativeType, map);
  return workTypeOfLabels(labels, map);
}

/** The issue numbers a pull-request body links with a closing keyword, or any `#n` as fallback. */
export function issueNumbersIn(body: string): number[] {
  const closing = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi;
  const found: number[] = [];
  for (const m of body.matchAll(closing)) found.push(Number(m[1]));
  if (found.length === 0)
    for (const m of body.matchAll(/(?:^|\s)#(\d+)\b/g))
      found.push(Number(m[1]));
  return [...new Set(found)];
}
