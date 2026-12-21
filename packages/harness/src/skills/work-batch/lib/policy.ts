/**
 * The batch policy: everything that decides whether an issue may join a
 * batch, what it costs and how it ranks, read from the consumer's
 * configuration and its change-area catalog.
 *
 * The skill's own section of `.config/jig.yaml`:
 *
 *   work_batch:
 *     point_budget: 16                         # the main limit
 *     size_points: { xs: 1, small: 2, medium: 6 }  # keys: exactly the batchable sizes
 *     max_items: 6                             # the item limit
 *     solo_flags: [privacy-review]             # added to the derived solo-only flags
 *     sizes: [xs, small, medium, large, xl]    # every size label, batchable or not
 *     ranking:
 *       sizes: { xs: 2, small: 1, medium: 0 }  # score of each batchable size
 *       provenance: 3                          # score of the follow-up label
 *       shared_area_label: 1                   # score of each shared area label
 *
 * The rest comes from fields other skills read too: the batchable sizes and
 * the label roles (`issue_tracker.labels`), the repository, type and context
 * labels (`review`), the labels that name an area
 * (`do_item.agents.codearea_areas`), the catalog
 * (`drive.change_areas_catalog`) and the label taxonomy
 * (`issue_tracker.taxonomy`), whose category labels under a context prefix
 * are known context labels.
 *
 * Where the repository's label taxonomy has a size group, size is an issue
 * facet (the tracker interface reads it wherever the tracker keeps it), and
 * so is type: every size the settings above name, and every type
 * `review.taxonomy.types` names, is read as a value of its facet, or as the
 * label of one, so a list keeps working whatever store the facet is in.
 * Without a size group there is no size facet, and sizes and types are read
 * from labels.
 *
 * The solo-only flags are derived, and configuration can only add to them:
 * the human-in-the-loop label and its facets, the manual-operations label,
 * every flag any catalog area carries, then `work_batch.solo_flags`. No
 * setting removes a derived one: a safety rule a setting can switch off is a
 * suggestion.
 */

import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { WorkBatchConfigError } from "./errors.ts";
import {
  consumerRoot,
  parseReviewConfig,
  withSource,
} from "../../../../../../plugin/shared/consumer.ts";
import { formatField } from "../../../../../../plugin/shared/config-layers.ts";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import { ruleList } from "../../../../../../plugin/shared/rule-matcher.ts";
import { parseTrackerLabels } from "../../../../../../plugin/shared/tracker-labels.ts";
import {
  catalogPathFromOverlay,
  areaOfLabel,
  parseAgentRouting,
} from "../../../shared/pickup/agent-routing.ts";
import { doItemSection } from "../../../../../../plugin/shared/pickup/overlay.ts";
import {
  facetsOf,
  parseTrackerConfig,
} from "../../../../../../plugin/shared/tracker/config.ts";
import {
  facetValueOf,
  type Facets,
  usable,
} from "../../../../../../plugin/shared/tracker/facets/config.ts";
import type { CanonicalState } from "../../../../../../plugin/shared/tracker/port.ts";
import { taxonomyAt } from "../../../../../../plugin/shared/taxonomy/config.ts";
import {
  lintTaxonomyFile,
  type Taxonomy,
} from "../../../../../../plugin/shared/taxonomy/taxonomy.ts";
import {
  type ChangeAreaCatalog,
  loadCatalogFile,
} from "../../../../../../plugin/shared/change-areas/change-areas-catalog.ts";

export const DEFAULT_POINT_BUDGET = 16;
export const DEFAULT_MAX_ITEMS = 6;
export const DEFAULT_SIZE_POINTS: Readonly<Record<string, number>> = {
  xs: 1,
  small: 2,
  medium: 6,
};
export const DEFAULT_RANKING: Readonly<Ranking> = {
  sizes: { xs: 2, small: 1, medium: 0 },
  provenance: 3,
  sharedAreaLabel: 1,
};

/** The fields of `work_batch`, and of `work_batch.ranking`. */
export const WORK_BATCH_FIELDS = [
  "point_budget",
  "size_points",
  "max_items",
  "solo_flags",
  "sizes",
  "ranking",
] as const;
export const RANKING_FIELDS = [
  "sizes",
  "provenance",
  "shared_area_label",
] as const;

export interface Ranking {
  /** Score of each batchable size; a size not listed scores 0. */
  sizes: Record<string, number>;
  /** Score of the follow-up label (`issue_tracker.labels.followup`). */
  provenance: number;
  /** Score of each shared area label the issue carries. */
  sharedAreaLabel: number;
}

/** The `work_batch` section, validated, defaults filled in. */
export interface WorkBatchSettings {
  pointBudget: number;
  sizePoints: Record<string, number>;
  maxItems: number;
  soloFlags: string[];
  /** Every size label; `null` when the repository lists none. */
  sizes: string[] | null;
  ranking: Ranking;
}

export interface BatchPolicy extends WorkBatchSettings {
  /**
   * Whether size is read from the issue's facet (the repository's label
   * taxonomy has a size group); otherwise from its labels.
   */
  facets: boolean;
  /** Whether type is read from the issue's facet; otherwise from its labels. */
  typeFacet: boolean;
  /** Sizes an issue may carry and join a batch (`issue_tracker.labels.batch_sizes`). */
  batchSizes: string[];
  /**
   * Every size label the repository names: `work_batch.sizes`, else the
   * batchable sizes and `review.taxonomy.sizes`. Without `work_batch.sizes`
   * a size label named nowhere (a `large` the repository never lists) cannot
   * be recognised as a size.
   */
  knownSizes: string[];
  /** The solo-only flags: derived, then `work_batch.solo_flags`; sorted. */
  soloFlags: string[];
  /** A label starting with one of these is solo-only too (the `<hitl>:` facets). */
  soloFlagPrefixes: string[];
  epicLabel: string;
  /** `issue_tracker.labels.epic_types`: issue types that mark an epic. */
  epicTypes: string[];
  followupLabel: string;
  /** The repository label a batch item must carry; `null` = not checked. */
  repoLabel: string | null;
  /**
   * An issue need not carry `repoLabel`: the tracker is one GitHub repository's
   * and the taxonomy names no other, so every issue in it belongs here.
   */
  repoLabelImplied: boolean;
  /** Every repository label; an issue may carry only one. */
  repoLabels: string[];
  /** The types an issue may have, one of which it must have (as labels, or type values where `facets`); `null` = not checked. */
  typeLabels: string[] | null;
  /** The prefixes of context labels, one of which an issue must carry; `null` = not checked. */
  contextPrefixes: string[] | null;
  /** Area-naming label (lower case) → the area it names (`do_item.agents.codearea_areas`). */
  areaNaming: Record<string, string>;
  /**
   * Area-naming label (lower case) → the label as the configuration spells
   * it. The tracker matches label names exactly, so a label the proposal
   * queries by goes out in this spelling, never the lower-case key.
   */
  areaNamingSpelling: Record<string, string>;
  /**
   * Catalog area → the flags every change there carries (`tracker.flags`),
   * sorted; only areas that carry one. An issue labelled for such an area is
   * solo-only even when the flag itself is missing from its labels.
   */
  areaFlags: Record<string, string[]>;
  /**
   * The tracker's state name (lower case, trimmed) → its canonical state
   * (`issue_tracker.states`), for a state the tracker reports with no
   * category it is known by.
   */
  stateNames: Record<string, CanonicalState>;
  /** Every label known to name or belong to an area, lower case. */
  knownAreaLabels: string[];
  /**
   * Every label the configuration already names, lower case: the
   * area-naming labels, the labels `do_item.agents.labels` routes, every
   * catalog area's `labels` and `tracker.labels`, and every label of a
   * taxonomy category that starts with a context prefix. A context label
   * outside it names nothing the repository knows.
   */
  knownContextLabels: string[];
  /** Taxonomy labels under a context prefix, lower case. */
  taxonomyContextLabels: string[];
  /** The `<prefix>:` of the area-naming labels, lower case: what an area label looks like. */
  areaLabelPrefixes: string[];
}

function wholeNumber(value: unknown, field: string, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min)
    throw new WorkBatchConfigError(`${field} must be a whole number ≥ ${min}`);
  return value;
}

function labelList(value: unknown, field: string): string[] {
  if (
    !Array.isArray(value) ||
    value.some((l) => typeof l !== "string" || l.trim() === "") ||
    new Set(value).size !== value.length
  )
    throw new WorkBatchConfigError(
      `${field} must be a list of distinct nonempty label names`,
    );
  return value as string[];
}

/** `work_batch.solo_flags`, read by the rule matcher as one rule over the item's labels. */
function soloFlagList(value: unknown): string[] {
  const rule = ruleList("work_batch.solo_flags", value);
  if (!rule.ok) throw new WorkBatchConfigError(rule.failure.reason);
  return typeof rule.value === "string" ? [] : [...(rule.value.labels ?? [])];
}

/** A map from batchable size to a whole number, keys checked against `batchSizes`. */
function sizeMap(
  value: unknown,
  field: string,
  min: number,
): Record<string, number> {
  if (!isRecord(value))
    throw new WorkBatchConfigError(`${field} must be a mapping`);
  const out: Record<string, number> = Object.create(null);
  for (const [size, n] of Object.entries(value))
    out[size] = wholeNumber(n, `${field}.${formatField([size])}`, min);
  return out;
}

function refuseUnknownKeys(
  section: Record<string, unknown>,
  known: readonly string[],
  where: string,
): void {
  for (const key of Object.keys(section))
    if (!known.includes(key))
      throw new WorkBatchConfigError(
        `${where}.${formatField([key])} is not a field of ${where} (${known.join(", ")})`,
      );
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((k) => b.includes(k));
}

function parseRanking(
  raw: unknown,
  batchSizes: string[],
  sizeOf: (entry: string) => string,
): Ranking {
  // Size names are the repository's own, so a default weight is looked up
  // as an own property only: `constructor` is a size like any other.
  const defaultSizes: Record<string, number> = Object.create(null);
  for (const s of batchSizes)
    defaultSizes[s] = Object.hasOwn(DEFAULT_RANKING.sizes, s)
      ? (DEFAULT_RANKING.sizes[s] ?? 0)
      : 0;
  if (raw === undefined || raw === null)
    return { ...DEFAULT_RANKING, sizes: defaultSizes };
  if (!isRecord(raw))
    throw new WorkBatchConfigError("work_batch.ranking must be a mapping");
  refuseUnknownKeys(raw, RANKING_FIELDS, "work_batch.ranking");
  let sizes = defaultSizes;
  if (raw.sizes !== undefined) {
    sizes = keysOf(sizeMap(raw.sizes, "work_batch.ranking.sizes", 0), sizeOf);
    for (const size of Object.keys(sizes))
      if (!batchSizes.includes(size))
        throw new WorkBatchConfigError(
          `work_batch.ranking.sizes.${formatField([size])} is not a batchable size (issue_tracker.labels.batch_sizes: ${batchSizes.join(", ")})`,
        );
  }
  return {
    sizes,
    provenance:
      raw.provenance === undefined
        ? DEFAULT_RANKING.provenance
        : wholeNumber(raw.provenance, "work_batch.ranking.provenance", 0),
    sharedAreaLabel:
      raw.shared_area_label === undefined
        ? DEFAULT_RANKING.sharedAreaLabel
        : wholeNumber(
            raw.shared_area_label,
            "work_batch.ranking.shared_area_label",
            0,
          ),
  };
}

/**
 * Why the size points do not price exactly the batchable sizes, or `null`
 * when they do. `keys` are the keys of `work_batch.size_points`, `null` when
 * it is not set (the defaults then price `xs`, `small`, `medium`). The audit's
 * configuration check asks the same question.
 */
export function sizePointsMismatch(
  keys: readonly string[] | null,
  batchSizes: readonly string[],
): string | null {
  if (keys === null)
    return sameKeys(Object.keys(DEFAULT_SIZE_POINTS), batchSizes)
      ? null
      : `work_batch.size_points must be set: issue_tracker.labels.batch_sizes is ${batchSizes.join(", ")}, and the default points price ${Object.keys(DEFAULT_SIZE_POINTS).join(", ")}`;
  return sameKeys(keys, batchSizes)
    ? null
    : `work_batch.size_points must price exactly issue_tracker.labels.batch_sizes (${batchSizes.join(", ")}), not ${keys.join(", ")}`;
}

/**
 * The sizes whose issues need a verdict before they stay in a batch: the most
 * expensive batchable size (`medium` by default), the size whose label is
 * least reliable in both directions. A person gives the verdict; a batch the
 * dispatcher forms has nobody to give it, so it leaves these sizes out. None
 * when every batchable size costs the same.
 */
export function verdictSizes(
  policy: Pick<WorkBatchSettings, "sizePoints">,
): string[] {
  const sizes = Object.keys(policy.sizePoints);
  const points = sizes.map((s) => policy.sizePoints[s] ?? 0);
  const max = Math.max(...points);
  if (points.every((p) => p === max)) return [];
  return sizes.filter((s) => policy.sizePoints[s] === max);
}

/**
 * Validate the `work_batch` section of a parsed overlay against the
 * repository's batchable sizes. Throws, naming the field, on a wrong type, an
 * unknown field, or size points whose keys are not exactly the batchable
 * sizes: a size without points could not be priced, and points for a size
 * that may not be batched price nothing.
 */
export function parseWorkBatchSection(
  overlay: Record<string, unknown>,
  batchSizes: string[],
  sizeOf: (entry: string) => string = (entry) => entry,
): WorkBatchSettings {
  const raw = overlay.work_batch;
  if (raw !== undefined && raw !== null && !isRecord(raw))
    throw new WorkBatchConfigError("work_batch must be a mapping");
  const section = (raw ?? {}) as Record<string, unknown>;
  refuseUnknownKeys(section, WORK_BATCH_FIELDS, "work_batch");

  const sizePoints =
    section.size_points === undefined
      ? { ...DEFAULT_SIZE_POINTS }
      : keysOf(
          sizeMap(section.size_points, "work_batch.size_points", 1),
          sizeOf,
        );
  const mismatch = sizePointsMismatch(
    section.size_points === undefined ? null : Object.keys(sizePoints),
    batchSizes,
  );
  if (mismatch !== null) throw new WorkBatchConfigError(mismatch);

  let sizes: string[] | null = null;
  if (section.sizes !== undefined && section.sizes !== null) {
    sizes = labelList(section.sizes, "work_batch.sizes").map(sizeOf);
    const missing = batchSizes.filter((s) => !sizes?.includes(s));
    if (missing.length > 0)
      throw new WorkBatchConfigError(
        `work_batch.sizes must list every batchable size too; it lacks ${missing.join(", ")}`,
      );
  }

  return {
    pointBudget:
      section.point_budget === undefined
        ? DEFAULT_POINT_BUDGET
        : wholeNumber(section.point_budget, "work_batch.point_budget", 1),
    sizePoints,
    maxItems:
      section.max_items === undefined
        ? DEFAULT_MAX_ITEMS
        : wholeNumber(section.max_items, "work_batch.max_items", 1),
    soloFlags:
      section.solo_flags === undefined || section.solo_flags === null
        ? []
        : soloFlagList(section.solo_flags),
    sizes,
    ranking: parseRanking(section.ranking, batchSizes, sizeOf),
  };
}

/** `map` with each key read through `sizeOf`. */
function keysOf(
  map: Record<string, number>,
  sizeOf: (entry: string) => string,
): Record<string, number> {
  const out: Record<string, number> = Object.create(null);
  for (const [key, n] of Object.entries(map)) out[sizeOf(key)] = n;
  return out;
}

/** The `<prefix>:` a label starts with, lower case; `null` when it has none. */
export function labelPrefix(label: string): string | null {
  const colon = label.indexOf(":");
  return colon <= 0 ? null : label.slice(0, colon + 1).toLowerCase();
}

// The repository label a pool must carry, checked against the taxonomy it
// must belong to; `null` when the repository declares none.
function repoLabelOf(
  review: ReturnType<typeof parseReviewConfig>,
): string | null {
  const repoLabel = review.repo_label?.trim() ? review.repo_label : null;
  const repos = review.taxonomy?.repos ?? [];
  if (repoLabel !== null && repos.length > 0 && !repos.includes(repoLabel))
    throw new WorkBatchConfigError(
      `review.repo_label ${repoLabel} is not one of review.taxonomy.repos`,
    );
  return repoLabel;
}

// The labels that name an area (the routing's area-naming labels and every
// catalog area's tracker labels) and, wider, every label the configuration
// knows as context: those, the routing's other labels, each area's own and
// the taxonomy's category labels under a context prefix. A taxonomy label
// names no area: only the routing and the catalog say what an area is.
function knownLabels(
  routing: ReturnType<typeof parseAgentRouting>,
  catalog: ChangeAreaCatalog | null,
  taxonomyContextLabels: readonly string[],
): { area: string[]; context: string[] } {
  const areas = [...(catalog?.values() ?? [])];
  const area = new Set([
    ...routing.codeareaAreas.map((e) => e.key.toLowerCase()),
    ...areas.flatMap((a) => a.trackerLabels.map((l) => l.toLowerCase())),
  ]);
  const context = new Set([
    ...area,
    ...routing.labels.map((e) => e.key.toLowerCase()),
    ...areas.flatMap((a) => a.labels.map((l) => l.toLowerCase())),
    ...taxonomyContextLabels,
  ]);
  return { area: [...area].sort(), context: [...context].sort() };
}

/**
 * The keys of `do_item.agents.codearea_areas` as written. The routing reader
 * lower-cases them for matching; it has already validated their shape.
 */
function configuredLabelKeys(overlay: Record<string, unknown>): string[] {
  const section = doItemSection(overlay);
  const agents = isRecord(section) ? section.agents : undefined;
  const areas = isRecord(agents) ? agents.codearea_areas : undefined;
  return isRecord(areas) ? Object.keys(areas) : [];
}

/**
 * The policy's lookups by a name a repository chooses (a label, an area key,
 * a state name), none inheriting `Object.prototype`: `constructor` and
 * `__proto__` are names like any other.
 */
function lookups(
  overlay: Record<string, unknown>,
  routing: ReturnType<typeof parseAgentRouting>,
  catalog: ChangeAreaCatalog | null,
): Pick<
  BatchPolicy,
  "areaNaming" | "areaNamingSpelling" | "areaFlags" | "stateNames"
> {
  const areaNaming: Record<string, string> = Object.create(null);
  for (const { key, result } of routing.codeareaAreas)
    areaNaming[key.toLowerCase()] = result;
  const areaNamingSpelling: Record<string, string> = Object.create(null);
  // The last spelling wins, as it does for the area the label routes to.
  for (const label of configuredLabelKeys(overlay))
    areaNamingSpelling[label.toLowerCase()] = label;
  const areaFlags: Record<string, string[]> = Object.create(null);
  for (const [key, area] of catalog ?? [])
    if (area.flags.length > 0) areaFlags[key] = [...new Set(area.flags)].sort();
  const stateNames: Record<string, CanonicalState> = Object.create(null);
  for (const [state, name] of Object.entries(
    parseTrackerConfig(overlay).states,
  ))
    if (name !== null)
      stateNames[name.trim().toLowerCase()] ??= state as CanonicalState;
  return { areaNaming, areaNamingSpelling, areaFlags, stateNames };
}

/**
 * The area an area-naming label names (`do_item.agents.codearea_areas`), as
 * the rule matcher's lookup reads the map, or `undefined`.
 */
export function areaNamedBy(
  policy: Pick<BatchPolicy, "areaNaming">,
  label: string,
): string | undefined {
  const entries = Object.entries(policy.areaNaming).map(([key, result]) => ({
    key,
    result,
  }));
  return areaOfLabel({ codeareaAreas: entries }, label);
}

/**
 * The policy from a parsed overlay, the catalog (`null` when the repository
 * declares none), the repository's resolved facets (`null`: none known,
 * so sizes and types are read from labels) and its label taxonomy (`null`:
 * none, so only the routing and the catalog name context labels). Throws,
 * naming the field, when the overlay is not valid for any skill that reads it.
 */
export function batchPolicy(
  overlay: Record<string, unknown>,
  catalog: ChangeAreaCatalog | null,
  facets: Facets | null = null,
  taxonomy: Taxonomy | null = null,
): BatchPolicy {
  const labels = parseTrackerLabels(overlay);
  const review = parseReviewConfig(overlay.review);
  const routing = parseAgentRouting(overlay);
  const faceted = facets !== null && usable(facets.size);
  const sizeOf = facetValueOf(faceted ? facets.size : undefined);
  const typed = facets !== null && usable(facets.type);
  const typeOf = facetValueOf(typed ? facets.type : undefined);
  const batchSizes = labels.batchSizes.map(sizeOf);
  const settings = parseWorkBatchSection(overlay, batchSizes, sizeOf);

  const catalogFlags = [...(catalog?.values() ?? [])].flatMap((a) => a.flags);
  const soloFlags = [
    ...new Set([
      labels.hitl,
      labels.manualOps,
      ...catalogFlags,
      ...settings.soloFlags,
    ]),
  ].sort();

  const repoLabel = repoLabelOf(review);
  const repos = review.taxonomy?.repos ?? [];
  const contextPrefixes = review.taxonomy?.context_prefixes ?? null;
  const taxonomyContextLabels = (taxonomy?.categories ?? [])
    .flatMap((category) => category.labels)
    .filter((label) =>
      contextPrefixes?.some((prefix) => label.startsWith(prefix)),
    )
    .map((label) => label.toLowerCase());
  const known = knownLabels(routing, catalog, taxonomyContextLabels);
  const prefixes = routing.codeareaAreas
    .map((e) => labelPrefix(e.key.toLowerCase()))
    .filter((p): p is string => p !== null);

  return {
    ...settings,
    facets: faceted,
    typeFacet: typed,
    batchSizes,
    knownSizes: [
      ...new Set([
        ...(settings.sizes ?? batchSizes),
        ...(review.taxonomy?.sizes ?? []).map(sizeOf),
      ]),
    ],
    soloFlags,
    soloFlagPrefixes: [
      ...new Set([`${labels.hitl}:`, `${labels.hitl.trim()}:`]),
    ],
    epicLabel: labels.epic,
    epicTypes: labels.epicTypes,
    followupLabel: labels.followup,
    repoLabel,
    repoLabelImplied:
      repoLabel !== null &&
      parseTrackerConfig(overlay).adapter === "github" &&
      repos.every((r) => r === repoLabel),
    repoLabels: [...new Set([...repos, ...(repoLabel ? [repoLabel] : [])])],
    typeLabels: review.taxonomy?.types?.map(typeOf) ?? null,
    contextPrefixes,
    ...lookups(overlay, routing, catalog),
    knownAreaLabels: known.area,
    knownContextLabels: known.context,
    taxonomyContextLabels,
    areaLabelPrefixes: [...new Set(prefixes)].sort(),
  };
}

/** The catalog path the overlay declares, or `override`; `null` when neither. */
export function catalogPath(
  overlay: Record<string, unknown>,
  override?: string,
): string | null {
  if (override !== undefined)
    return isAbsolute(override) ? override : join(consumerRoot(), override);
  return catalogPathFromOverlay(overlay);
}

/**
 * The catalog, read in full. A declared catalog that cannot be read is an
 * error, not an empty catalog: its areas' flags are solo-only flags, and
 * reading none would admit what they hold back.
 */
export function readCatalog(path: string | null): ChangeAreaCatalog | null {
  return path === null ? null : loadCatalogFile(path);
}

/**
 * The label taxonomy `setting` names from `root`; `null` when the file does
 * not exist or fails its lint. A taxonomy only widens the known context
 * labels, so reading none holds back what it would have admitted, never the
 * reverse.
 */
function readTaxonomy(root: string, setting: string): Taxonomy | null {
  const path = taxonomyAt(root, setting);
  return existsSync(path) ? lintTaxonomyFile(path).taxonomy : null;
}

/**
 * `batchPolicy`, with the facets and the label taxonomy of the repository at
 * `root`, its errors naming the file or variable at fault.
 */
export function policyFrom(
  overlay: Record<string, unknown>,
  catalog: ChangeAreaCatalog | null,
  root: string = consumerRoot(),
): BatchPolicy {
  try {
    const tracker = parseTrackerConfig(overlay);
    return batchPolicy(
      overlay,
      catalog,
      facetsOf(tracker, root),
      readTaxonomy(root, tracker.taxonomy),
    );
  } catch (err) {
    throw withSource(
      overlay,
      ["work_batch", "issue_tracker", "review", "do_item", "drive"],
      err,
    );
  }
}
