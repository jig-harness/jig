/**
 * The pull-request size budget (`pull_requests.size_budget`): what counts as
 * authored change, the closed list of reason classes an accepted oversize
 * must carry, and the expected changed-line range of an issue's size.
 *
 * The starting budget is about 500 authored changed lines (module M7): the
 * public study of 84,589 merged pull requests
 * (https://siddhantkhare.com/writing/what-happens-after-an-agent-pull-request-merges)
 * found the repair gap (including reverts) between agent and human changes fall
 * from 6.7 points to 1.1 once repository and size band were held equal, and 58%
 * of repaired agent changes were over 500 added-plus-deleted lines. It serves
 * as an approximate starting point; a repository replaces it with the
 * distribution of its own merged pull requests measured in authored lines. The
 * plugin's default stays no budget: an unset budget refuses nothing.
 */
import { JigError } from "../errors.ts";
import { isRecord } from "../guards.ts";

/** The reasons an accepted oversize may name; a repository tool can count them. */
export const OVERSIZE_REASON_CLASSES = [
  "mechanical-rewrite",
  "generated-output-outside-declared-paths",
  "indivisible-change",
] as const;
export type OversizeReasonClass = (typeof OVERSIZE_REASON_CLASSES)[number];

/** The expected changed lines of an issue of one size, drawn from merged history. */
export interface SizeRange {
  size: string;
  /** The lowest changed lines of the expected range (its lower quartile). */
  min: number;
  /** The highest changed lines of the expected range (its upper quartile). */
  max: number;
}

const isWhole = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** A normalized reason class: case-insensitive, spaces and underscores as hyphens. */
function normalizeReasonClass(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
}

/** Spellings that name each class, including the issue-wording form with "the". */
const REASON_CLASS_ALIASES: Readonly<Record<string, OversizeReasonClass>> = {
  "mechanical-rewrite": "mechanical-rewrite",
  "generated-output-outside-declared-paths":
    "generated-output-outside-declared-paths",
  "generated-output-outside-the-declared-paths":
    "generated-output-outside-declared-paths",
  "indivisible-change": "indivisible-change",
};

/** The canonical class a value names, or `null` when it is outside the closed list. */
function canonicalReasonClass(value: string): OversizeReasonClass | null {
  const key = normalizeReasonClass(value);
  return Object.hasOwn(REASON_CLASS_ALIASES, key)
    ? (REASON_CLASS_ALIASES[key] ?? null)
    : null;
}

/**
 * An accepted oversize: `--accept-oversize <reason>` with the class either
 * prefixed as `<class>: <reason>` or given as `--accept-oversize-class
 * <class>`. Without a class it is refused, naming the closed list.
 */
export function parseOversizeAcceptance(
  text: string,
  explicitClass: string | null,
):
  | { ok: true; reasonClass: OversizeReasonClass; reason: string }
  | { ok: false; reason: string } {
  const raw = text.trim();
  let className = explicitClass;
  let reason = raw;
  if (className === null) {
    const colon = raw.indexOf(":");
    if (colon > 0) {
      className = raw.slice(0, colon).trim();
      reason = raw.slice(colon + 1).trim();
    }
  }
  if (className === null || className === "")
    return {
      ok: false,
      reason: `an accepted oversize needs a reason class (${reasonClassList()}): re-run with --accept-oversize-class <class> or --accept-oversize "<class>: <reason>"`,
    };
  const canonical = canonicalReasonClass(className);
  if (canonical === null)
    return {
      ok: false,
      reason: `the reason class ${JSON.stringify(className)} is not one of ${reasonClassList()}`,
    };
  if (reason === "")
    return {
      ok: false,
      reason: `the reason class ${canonical} needs the free-text reason beside it`,
    };
  return { ok: true, reasonClass: canonical, reason };
}

function rangeFields(entry: unknown, at: string): SizeRange {
  if (!isRecord(entry))
    throw new JigError(
      "pr-policy-invalid",
      `${at} must be a mapping with size, min and max`,
    );
  for (const key of Object.keys(entry))
    if (key !== "size" && key !== "min" && key !== "max")
      throw new JigError(
        "pr-policy-invalid",
        `${at}.${key} is not a known field (size, min, max)`,
      );
  const size = entry.size;
  if (typeof size !== "string" || size.trim() === "")
    throw new JigError(
      "pr-policy-invalid",
      `${at}.size must be a nonempty string`,
    );
  if (!isWhole(entry.min))
    throw new JigError(
      "pr-policy-invalid",
      `${at}.min must be a whole number of 0 or more`,
    );
  if (!isWhole(entry.max))
    throw new JigError(
      "pr-policy-invalid",
      `${at}.max must be a whole number of 0 or more`,
    );
  if (entry.min > entry.max)
    throw new JigError(
      "pr-policy-invalid",
      `${at}.min must not be larger than its max`,
    );
  return { size: size.trim(), min: entry.min, max: entry.max };
}

function parseRangeEntry(
  entry: unknown,
  i: number,
  seen: Set<string>,
): SizeRange {
  const at = `pull_requests.size_ranges[${i}]`;
  const range = rangeFields(entry, at);
  const key = range.size.toLowerCase();
  if (seen.has(key))
    throw new JigError(
      "pr-policy-invalid",
      `${at}.size ${JSON.stringify(range.size)} appears twice`,
    );
  seen.add(key);
  return range;
}

/** Validate `pull_requests.size_ranges`: a list of {size, min, max}, each size once, min ≤ max. */
export function parseSizeRanges(raw: unknown): SizeRange[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw))
    throw new JigError(
      "pr-policy-invalid",
      "pull_requests.size_ranges must be a list",
    );
  const seen = new Set<string>();
  return raw.map((entry, i) => parseRangeEntry(entry, i, seen));
}

/**
 * The expected range of a change whose issue has size `size`, or `null` when
 * the repository declares no range for it.
 */
export function expectedRange(
  ranges: readonly SizeRange[],
  size: string | null | undefined,
): SizeRange | null {
  if (size === null || size === undefined) return null;
  const key = size.trim().toLowerCase();
  return ranges.find((r) => r.size.toLowerCase() === key) ?? null;
}

export type SizeBudgetFit = "fits" | "may-exceed" | "over";

/**
 * How an issue's size fits `budget`: `over` when the whole expected range
 * is over it (its lowest expected change is already over), `may-exceed` when
 * only the upper end passes it, and `fits` otherwise. `null` without a range
 * or a budget.
 */
export function sizeBudgetFit(
  ranges: readonly SizeRange[],
  size: string | null | undefined,
  budget: number | null,
): { range: SizeRange; fit: SizeBudgetFit } | null {
  const range = expectedRange(ranges, size);
  if (range === null || budget === null) return null;
  if (range.min > budget) return { range, fit: "over" };
  if (range.max > budget) return { range, fit: "may-exceed" };
  return { range, fit: "fits" };
}

/** One line for a person when an issue's size implies or may exceed the budget. */
export function sizeBudgetWarning(
  ranges: readonly SizeRange[],
  size: string | null | undefined,
  budget: number | null,
): string | null {
  const checked = sizeBudgetFit(ranges, size, budget);
  if (checked === null || checked.fit === "fits") return null;
  const { range, fit } = checked;
  const source = `the repository's merged history (${range.min}–${range.max} changed lines)`;
  return fit === "over"
    ? `issue size ${range.size} maps to ${source}, which implies a pull request over pull_requests.size_budget (${budget}): split it before code is written`
    : `issue size ${range.size} maps to ${source}, whose upper end is over pull_requests.size_budget (${budget}): it may need splitting before code is written`;
}

/** The closed list in the CLI's error wording. */
export function reasonClassList(): string {
  const human = {
    "mechanical-rewrite": "mechanical rewrite",
    "generated-output-outside-declared-paths":
      "generated output outside the declared paths",
    "indivisible-change": "indivisible change",
  } as const;
  return OVERSIZE_REASON_CLASSES.map((c) => `${c} (${human[c]})`).join(", ");
}
