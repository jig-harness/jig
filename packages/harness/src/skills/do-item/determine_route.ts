/**
 * Derive the route an issue's implementer runs on: the agent, the
 * complexity tier and the effort, from the issue JSON `get_issue.ts` prints
 * and the consumer's routing rules (`routing`; `shared/pickup/routing.ts`).
 *
 * The steps:
 *   1. the agent, exactly as `determine_agent.ts` chooses it;
 *   2. the base: the tier from the complexity table over the work type
 *      (`determine_type.ts`) and the size facet, an unknown size read as M,
 *      replaced by the type row's own tier where it names one, and set to
 *      `complex` by a label in `routing.complex_flags` the item carries or
 *      an area it seeds declares; the effort from the type's row.
 *      `unknown`, and a type with no row, take the strictest row;
 *   3. the raises, each class moving the effort up one step at most once, in
 *      this order: a flag label, a mandatory review of an area the item's
 *      labels reach, a size too large to batch, the human-in-the-loop label;
 *   4. the cap: an effort raised past `max` stays at `max`, and a raise never
 *      moves the tier;
 *   5. the translation: the tier to the runtime's family alias (the
 *      `pickup` stage's cell of `routing.stages`, else `routing.models`, a
 *      route being the pickup's) and the model the runtime takes for it
 *      (`plugin/shared/model-families.ts`), the effort to the runtime's
 *      spelling (`routing.efforts`).
 * Every part carries the rule that gave it in `reasons`.
 *
 * It prints the proposed route only: whether it was applied is for the
 * delegation to say, and what the implementer ran on is for the runtime to
 * report.
 *
 * Type: Discovery
 * Input: JSON with the issue's `type`, `size`, `labels`, `title` and
 * `nativeType`. Where the repository has a size facet, the size raise reads
 * the item's `size`, and each size the configuration lists is read as a
 * size value or as the label of one; without one, it reads the labels.
 * Output: JSON `{ agent, type, size, tier, effort, model, runtime_model,
 *   delegation_model, runtime_effort, runtime, declared, fields, reasons }`
 *   with `delegation_model` present when the route selects a model.
 *
 * Usage:
 *     jig skill do-item determine_route <issue-json-file>
 *     jig skill do-item determine_route -          (reads stdin)
 *
 * Exit codes: 0 routed, 2 unreadable input, 1 a configuration the loading
 * rules refuse.
 */

import { existsSync, readFileSync } from "node:fs";
import {
  consumerRoot,
  parseReviewConfig,
  readConfig,
  withSource,
} from "../../../../../plugin/shared/consumer.ts";
import { detectHarness } from "../../../../../plugin/shared/harness.ts";
import {
  delegationModel,
  runtimeModel,
} from "../../../../../plugin/shared/model-families.ts";
import {
  claudeCode,
  claudeModelIds,
} from "../../../../../plugin/shared/agent-harness/claude-code.ts";
import { parseTrackerLabels } from "../../../../../plugin/shared/tracker-labels.ts";
import {
  type MapEntry,
  matchOne,
  reason,
} from "../../../../../plugin/shared/rule-matcher.ts";
import { applyImpliedClosure } from "../../../../../plugin/shared/change-areas/resolve.ts";
import type { ChangeAreaCatalog } from "../../../../../plugin/shared/change-areas/change-areas-catalog.ts";
import {
  taxonomyAt,
  taxonomySetting,
} from "../../../../../plugin/shared/taxonomy/config.ts";
import { lintTaxonomyFile } from "../../../../../plugin/shared/taxonomy/taxonomy.ts";
import { labelCodec } from "../../shared/tracker/facets/label.ts";
import { declaresLabel } from "../../shared/taxonomy/validate.ts";
import { determineAgents, loadCatalog } from "./determine_agent.ts";
import {
  type AgentRouting,
  catalogPathFromOverlay,
  areaOfLabel,
  parseAgentRouting,
} from "../../shared/pickup/agent-routing.ts";
import {
  deriveType,
  issueFacts,
  type IssueFacts,
  printDerived,
  typeSettings,
} from "./determine_type.ts";
import {
  facetsOf,
  parseTrackerConfig,
} from "../../../../../plugin/shared/tracker/config.ts";
import {
  facetValueOf,
  type ResolvedFacet,
  usable,
} from "../../../../../plugin/shared/tracker/facets/config.ts";
import {
  EFFORTS,
  type Effort,
  modelCell,
  parseRouting,
  RoutingError,
  type RoutingRules,
  SIZE_STEPS,
  type SizeStep,
  type Stage,
  sizeStep,
  TIER_TABLE,
  type Tier,
  undeclaredRaiseLabels,
} from "../../../../../plugin/shared/pickup/routing.ts";
import {
  isDefaultType,
  UNKNOWN_TYPE,
  type WorkTypes,
} from "../../../../../plugin/shared/pickup/work-types.ts";

/** A mandatory review the item's labels reach: the area and its skills. */
export interface Review {
  area: string;
  skills: string[];
}

/** What the catalog says about the item, or `null` when a declared catalog cannot be read. */
export interface CatalogFacts {
  /** Every flag the catalog's areas declare. */
  flags: string[];
  /** The mandatory reviews of the areas the item's labels seed, and their `impliedBy` closure. */
  reviews: Review[];
  /** The flags the areas the item's labels seed, and their `impliedBy` closure, declare. */
  seededFlags?: string[];
}

/** Everything the derivation reads besides the rules. */
export interface RouteFacts {
  agent: string;
  type: string;
  labels: string[];
  /** `null`: a catalog is declared and cannot be read. */
  catalog: CatalogFacts | null;
  /** `issue_tracker.labels.hitl`. */
  hitl: string;
  /** The size labels the repository knows, batchable or not. */
  knownSizes: string[];
  /** `issue_tracker.labels.batch_sizes`. */
  batchSizes: string[];
  /**
   * The item's size where the repository has a size facet: its value, or
   * none; absent, the size raise reads the item's labels.
   */
  sizes?: string[];
  /** The runtime's name (`claude-code`, `codex`), or `null` when none is identified. */
  runtime: string | null;
  /** Whether the runtime's compatible CLI takes a catalog model id; default true for a route report. */
  modelIds?: boolean;
}

export type Source = "rules" | "person" | "settings" | "pin";

/** One field of a route: what was named in place of the rules, and by whom. */
export interface FieldSource {
  requested: string | null;
  source: Source;
}

export interface Route {
  agent: string;
  type: string;
  /** The size step the complexity table read, an unknown size as M. */
  size: SizeStep;
  tier: Tier;
  effort: Effort;
  /** The tier's family alias for the runtime, or `null` when it has none. */
  model: string | null;
  /** The model a compatible CLI is given for the alias: the catalog id, or the alias on an alias-only launcher. */
  runtime_model: string | null;
  /** The model a subagent delegation is given: Claude's family alias, Codex's model id, a name outside the catalog as written. */
  delegation_model?: string;
  /** The effort as the runtime spells it. */
  runtime_effort: string;
  runtime: string | null;
  /** Whether the repository declares `routing`: a route is applied only then. */
  declared: boolean;
  fields: { tier: FieldSource; effort: FieldSource; model: FieldSource };
  reasons: string[];
}

const fold = (label: string) => label.trim().toLowerCase();

const COMPLEX_FLAGS = "routing.complex_flags";
const RAISE_FLAGS = "routing.raise.flags";
const RAISE_SIZES = "routing.raise.sizes";

/**
 * The default size raise: the known sizes outside `batch_sizes`, else
 * `[large]`; a size `batch_sizes` names never raises, the fallback included.
 */
export function defaultRaiseSizes(
  knownSizes: string[],
  batchSizes: string[],
): string[] {
  const batchable = new Set(batchSizes.map(fold));
  const large = knownSizes.filter((s) => !batchable.has(fold(s)));
  if (large.length > 0) return large;
  return batchable.has("large") ? [] : ["large"];
}

/** Whether `label` is the human-in-the-loop label or one of its facets. */
const isHitl = (label: string, hitl: string) =>
  fold(label) === fold(hitl) || fold(label).startsWith(`${fold(hitl)}:`);

/** The flag raise, or `null`. */
function flagRaise(facts: RouteFacts, rules: RoutingRules): string | null {
  if (rules.raise.flags === "catalog" && facts.catalog === null)
    return "the catalog cannot be read, so its flags are taken to apply";
  const flags =
    rules.raise.flags === "catalog"
      ? (facts.catalog?.flags ?? [])
      : rules.raise.flags;
  // The human-in-the-loop label raises once, in its own class, even where
  // the catalog also lists it as a flag.
  const labels = facts.labels.filter((l) => !isHitl(l, facts.hitl));
  const match = matchOne(RAISE_FLAGS, { labels: flags }, { labels });
  return match === null ? null : reason(match);
}

/** The mandatory-review raise, or `null`. */
function reviewRaise(facts: RouteFacts, rules: RoutingRules): string | null {
  if (!rules.raise.reviews) return null;
  if (facts.catalog === null)
    return "the catalog cannot be read, so a mandatory review is taken to apply";
  const review = facts.catalog.reviews[0];
  return review === undefined
    ? null
    : `area ${review.area}'s mandatory review (${review.skills.join(", ")})`;
}

/** The size raise, or `null`. */
function sizeRaise(facts: RouteFacts, rules: RoutingRules): string | null {
  const sizes =
    rules.raise.sizes ?? defaultRaiseSizes(facts.knownSizes, facts.batchSizes);
  const match = matchOne(
    RAISE_SIZES,
    { size: sizes },
    { size: facts.sizes ?? facts.labels },
  );
  return match === null ? null : reason(match);
}

/** The human-in-the-loop raise, or `null`. */
function hitlRaise(facts: RouteFacts): string | null {
  const hitl = facts.labels.find((l) => isHitl(l, facts.hitl));
  return hitl === undefined ? null : `human-in-the-loop label ${hitl}`;
}

/** Each raise that fires, in the order the reasons give them. */
function raises(facts: RouteFacts, rules: RoutingRules): string[] {
  return [
    flagRaise(facts, rules),
    reviewRaise(facts, rules),
    sizeRaise(facts, rules),
    hitlRaise(facts),
  ].filter((r): r is string => r !== null);
}

/**
 * The item's size step, from its size facet or its size labels, and the
 * reason. Where several sizes are recognised the largest wins, so the
 * order of the labels never changes the route.
 */
function sizeOf(facts: RouteFacts): { step: SizeStep | null; why: string } {
  let largest: SizeStep | null = null;
  for (const name of facts.sizes ?? facts.labels) {
    const step = sizeStep(name);
    if (
      step !== null &&
      (largest === null ||
        SIZE_STEPS.indexOf(step) > SIZE_STEPS.indexOf(largest))
    )
      largest = step;
  }
  if (largest !== null) return { step: largest, why: `size ${largest}` };
  const named = facts.sizes?.[0];
  return {
    step: null,
    why:
      named === undefined
        ? "no size, read as M"
        : `size ${named}, not one the table knows, read as M`,
  };
}

/** The complex flag the item carries or an area it seeds declares, or `null`. */
function complexFlag(facts: RouteFacts, rules: RoutingRules): string | null {
  if (rules.complexFlags.length === 0) return null;
  const rule = { labels: rules.complexFlags };
  const own = matchOne(COMPLEX_FLAGS, rule, { labels: facts.labels });
  if (own !== null) return reason(own);
  if (facts.catalog === null)
    return "the catalog cannot be read, so a complex flag is taken to apply";
  const seeded = matchOne(COMPLEX_FLAGS, rule, {
    labels: facts.catalog.seededFlags ?? [],
  });
  return seeded === null ? null : reason(seeded, "an area the item seeds");
}

/** The base tier and effort, and the reason for each. */
function baseOf(
  facts: RouteFacts,
  rules: RoutingRules,
  size: ReturnType<typeof sizeOf>,
): { tier: Tier; effort: Effort; tierWhy: string; effortWhy: string } {
  const own = Object.hasOwn(rules.rows, facts.type)
    ? rules.rows[facts.type]
    : undefined;
  if (own === undefined) {
    const why =
      facts.type === UNKNOWN_TYPE
        ? "type unknown: the strictest row"
        : `type ${facts.type} has no routing row: the strictest row`;
    return { ...rules.unknownRow, tierWhy: why, effortWhy: why };
  }
  const effortWhy = `type ${facts.type}`;
  if (own.tier !== null)
    return {
      tier: own.tier,
      effort: own.effort,
      tierWhy: `routing.types.${facts.type}.tier`,
      effortWhy,
    };
  const sizeTier =
    size.step === null ? undefined : rules.pickupTiersBySize[size.step];
  if (sizeTier !== undefined)
    return {
      tier: sizeTier,
      effort: own.effort,
      tierWhy: `routing.pickup_tiers_by_size.${size.step?.toLowerCase()}`,
      effortWhy,
    };
  // A type with no tier of its own is a default type: the table has its row.
  const table = isDefaultType(facts.type) ? TIER_TABLE[facts.type] : null;
  return {
    tier: table?.[size.step ?? "M"] ?? rules.unknownRow.tier,
    effort: own.effort,
    tierWhy: `type ${facts.type}, ${size.why}`,
    effortWhy,
  };
}

/** The effort after every raise, one step each, stopping at `max`. */
function raisedEffort(
  from: Effort,
  fired: string[],
  reasons: string[],
): Effort {
  const top = EFFORTS.length - 1;
  let step = EFFORTS.indexOf(from);
  for (const raise of fired) {
    const before = EFFORTS[step] as Effort;
    if (step === top) {
      reasons.push(`effort: ${before} (${raise}: already the highest effort)`);
      continue;
    }
    step += 1;
    reasons.push(`effort: ${EFFORTS[step]} (raised from ${before}: ${raise})`);
  }
  return EFFORTS[step] as Effort;
}

/** The launch stage a route is for: the implementer of a pickup. */
const ROUTE_STAGE: Stage = "pickup";

/** The tier's family alias for the runtime at the pickup stage, or `null`, with the reason. */
function modelFor(
  tier: Tier,
  runtime: string | null,
  rules: RoutingRules,
  reasons: string[],
  modelIds = true,
): string | null {
  if (runtime === null) {
    reasons.push("model: none (no runtime identified)");
    return null;
  }
  const cell = modelCell(rules, runtime, tier, ROUTE_STAGE);
  if (cell === undefined) {
    reasons.push(`model: none (no model for ${runtime})`);
    return null;
  }
  const model = cell.model;
  reasons.push(`model: ${model} (${cell.source})`);
  const given = runtimeModel(runtime, model, modelIds);
  if (given !== model)
    reasons.push(`model: ${given} for ${runtime} (the model ${model} names)`);
  return model;
}

/** The effort as the runtime spells it, with the reason where it differs. */
function spelledFor(
  effort: Effort,
  runtime: string | null,
  rules: RoutingRules,
  reasons: string[],
): string {
  const spelled =
    runtime === null ? undefined : rules.efforts[runtime]?.[effort];
  if (spelled === undefined) return effort;
  reasons.push(
    `effort: ${spelled} for ${runtime} (routing.efforts.${runtime}.${effort})`,
  );
  return spelled;
}

/** Derive the proposed route from the facts and the rules. */
export function deriveRoute(
  facts: RouteFacts,
  rules: RoutingRules,
  modelIds = facts.modelIds ?? true,
): Route {
  const reasons: string[] = [`agent: ${facts.agent} (determine_agent.ts)`];
  const size = sizeOf(facts);
  const base = baseOf(facts, rules, size);
  reasons.push(`tier: ${base.tier} (${base.tierWhy})`);
  const flag = complexFlag(facts, rules);
  const tier: Tier = flag === null ? base.tier : "complex";
  if (flag !== null) reasons.push(`tier: complex (${flag})`);
  reasons.push(`effort: ${base.effort} (${base.effortWhy})`);
  const effort = raisedEffort(base.effort, raises(facts, rules), reasons);
  const model = modelFor(tier, facts.runtime, rules, reasons, modelIds);
  const runtimeEffort = spelledFor(effort, facts.runtime, rules, reasons);
  const rulesField = (): FieldSource => ({ requested: null, source: "rules" });
  return {
    agent: facts.agent,
    type: facts.type,
    size: size.step ?? "M",
    tier,
    effort,
    model,
    runtime_model:
      model === null || facts.runtime === null
        ? null
        : runtimeModel(facts.runtime, model, modelIds),
    ...(model === null || facts.runtime === null
      ? {}
      : { delegation_model: delegationModel(facts.runtime, model) }),
    runtime_effort: runtimeEffort,
    runtime: facts.runtime,
    declared: rules.declared,
    fields: { tier: rulesField(), effort: rulesField(), model: rulesField() },
    reasons,
  };
}

/** A catalog field the route reads that is malformed: the catalog cannot be used for its facts. */
export class CatalogFieldError extends Error {}

const isStringList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");

// Only an omitted field is absent. A field written with no value reads as
// null, which the catalog's own schema refuses as it refuses any other shape.

/**
 * An area's `impliedBy`: absent is none; any shape but a list of the
 * catalog's area ids refuses, since the closure never follows an id no area
 * has and would drop the review the reference was written to reach.
 */
function impliedByOf(
  key: string,
  value: unknown,
  catalog: ChangeAreaCatalog,
): string[] {
  if (value === undefined) return [];
  if (!isStringList(value))
    throw new CatalogFieldError(
      `areas.${key}.impliedBy must be a list of area ids`,
    );
  const unknown = value.filter((id) => !catalog.has(id));
  if (unknown.length > 0)
    throw new CatalogFieldError(
      `areas.${key}.impliedBy names ${unknown.join(", ")}, which no area of the catalog is`,
    );
  return value;
}

/** An area's `review.skills`: absent is none, any shape but a list of names refuses. */
function reviewSkillsOf(key: string, value: unknown): string[] {
  if (value === undefined) return [];
  const skills =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>).skills
      : undefined;
  if (!isStringList(skills))
    throw new CatalogFieldError(
      `areas.${key}.review must be a mapping whose skills is a list of skill names`,
    );
  return skills.filter((s) => s !== "");
}

/**
 * The catalog's flags, and the mandatory reviews of the areas the labels
 * seed through `codearea_areas` and of every area their `impliedBy` closure
 * reaches: the side M3 reads mandatory reviews from. A review is mandatory
 * when the area's `review.skills` names a skill. A malformed `impliedBy` or
 * `review` in any area, or an area id no area has (an `impliedBy` entry, or
 * the `codearea_areas` target of one of the labels), throws
 * `CatalogFieldError` rather than dropping the obligation it carries.
 */
export function catalogFacts(
  catalog: ChangeAreaCatalog,
  labels: string[],
  codeareaAreas: readonly MapEntry<string>[],
): CatalogFacts {
  const flags = [...new Set([...catalog.values()].flatMap((a) => a.flags))];
  const seeds: string[] = [];
  for (const label of labels) {
    const target = areaOfLabel({ codeareaAreas }, label);
    if (target === undefined) continue;
    if (!catalog.has(target))
      throw new CatalogFieldError(
        `do_item.agents.codearea_areas maps ${label} to ${target}, which no area of the catalog is`,
      );
    seeds.push(target);
  }
  const areas: Record<string, { impliedBy: string[] }> = Object.create(null);
  const skillsOf = new Map<string, string[]>();
  for (const [key, area] of catalog) {
    areas[key] = {
      impliedBy: impliedByOf(key, area.fields.impliedBy, catalog),
    };
    skillsOf.set(key, reviewSkillsOf(key, area.fields.review));
  }
  const reviews: Review[] = [];
  const seededFlags = new Set<string>();
  for (const key of [...applyImpliedClosure(seeds, { areas })].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const named = skillsOf.get(key) ?? [];
    if (named.length > 0) reviews.push({ area: key, skills: named });
    for (const flag of catalog.get(key)?.flags ?? []) seededFlags.add(flag);
  }
  return { flags, reviews, seededFlags: [...seededFlags] };
}

/**
 * The size labels the repository knows: `work_batch.sizes`, else the
 * batchable sizes, and the taxonomy's sizes. Only the vocabulary is read:
 * the batching policy (points, budget, ranking) is `work-batch`'s to
 * validate, and a repository that does not batch must still route.
 */
function knownSizes(
  config: Record<string, unknown>,
  batchSizes: string[],
): string[] {
  const section = config.work_batch;
  const declared =
    typeof section === "object" && section !== null && !Array.isArray(section)
      ? (section as Record<string, unknown>).sizes
      : undefined;
  const review = parseReviewConfig(config.review);
  return [
    ...new Set([
      ...(isStringList(declared) ? declared : batchSizes),
      ...(review.taxonomy?.sizes ?? []),
    ]),
  ];
}

/**
 * Refuse a raise list naming a label the repository's label taxonomy does
 * not declare. A repository without a taxonomy file, or with one its own
 * lint refuses, has nothing to check against here.
 */
function refuseUndeclaredLabels(
  config: Record<string, unknown>,
  rules: RoutingRules,
  root: string,
): void {
  const path = taxonomyAt(root, taxonomySetting(config));
  if (!existsSync(path)) return;
  const taxonomy = lintTaxonomyFile(path).taxonomy;
  if (taxonomy === null) return;
  const undeclared = undeclaredRaiseLabels(rules, (label) =>
    declaresLabel(taxonomy, label),
  );
  const first = undeclared[0];
  if (first !== undefined)
    throw new RoutingError(
      `${first.field} names ${first.label}, which the label taxonomy (${path}) does not declare`,
    );
}

/**
 * The settings the route reads, an error naming the file or variable that set
 * one. `root` holds the label taxonomy; `null` reads none. `sizeProblem` is
 * why a size facet the repository has cannot be read.
 */
function readRouteSettings(
  config: Record<string, unknown>,
  workTypes: WorkTypes,
  root: string | null,
) {
  try {
    const rules = parseRouting(config, workTypes);
    if (root !== null) refuseUndeclaredLabels(config, rules, root);
    const labels = parseTrackerLabels(config);
    const facets = facetsOf(parseTrackerConfig(config), root);
    return {
      rules,
      agentRouting: parseAgentRouting(config),
      catalogPath: catalogPathFromOverlay(config),
      labels,
      sizes: knownSizes(config, labels.batchSizes),
      typeFacet: facets.type,
      sizeFacet: usable(facets.size) ? facets.size : null,
      sizeProblem: usable(facets.size) ? null : facets.size.problem,
    };
  } catch (e) {
    throw withSource(
      config,
      ["routing", "do_item", "drive", "issue_tracker", "work_batch", "review"],
      e,
    );
  }
}

/**
 * The catalog's facts for the item: none without a catalog, `null` for a
 * declared one that cannot be read, whose `impliedBy` or `review` is
 * malformed, or that has no area a label's `codearea_areas` target names,
 * which the raises take to apply. Agent routing still uses a
 * catalog its own reader accepts.
 */
function readCatalogFacts(
  catalogPath: string | null,
  issue: IssueFacts,
  agentRouting: AgentRouting,
): { catalog: ChangeAreaCatalog | null; facts: CatalogFacts | null } {
  if (catalogPath === null)
    return { catalog: null, facts: { flags: [], reviews: [] } };
  const { catalog, error } = loadCatalog(catalogPath);
  if (catalog === null) {
    console.error(`Catalog unavailable, raising as if it applied: ${error}`);
    return { catalog: null, facts: null };
  }
  try {
    return {
      catalog,
      facts: catalogFacts(catalog, issue.labels, agentRouting.codeareaAreas),
    };
  } catch (e) {
    if (!(e instanceof CatalogFieldError)) throw e;
    console.error(
      `Catalog unavailable, raising as if it applied: ${e.message}`,
    );
    return { catalog, facts: null };
  }
}

/** The facts and the rules from the configuration, an error naming its source. */
async function readInputs(
  issue: IssueFacts,
  snapshot?: { fields?: Readonly<Record<string, unknown>> },
) {
  const config = readConfig();
  const { workTypes, titleConvention } = typeSettings(config);
  const settings = readRouteSettings(config, workTypes, consumerRoot());
  const needsFields = Boolean(
    snapshot &&
      !snapshot.fields &&
      [settings.typeFacet, settings.sizeFacet].some(
        (facet) => facet?.store === "field",
      ),
  );
  const item = snapshot
    ? withSnapshotFacets(issue, settings, snapshot.fields)
    : issue;
  const verdict = await deriveType(item, workTypes, titleConvention);
  const { catalog, facts } = readCatalogFacts(
    settings.catalogPath,
    issue,
    settings.agentRouting,
  );
  const agents = determineAgents(
    issue.labels,
    issue.title,
    catalog,
    settings.agentRouting,
  );
  const runtime =
    process.env.JIG_ROUTE_RUNTIME || (detectHarness()?.name ?? null);
  const base = {
    agent: String(agents.primary_agent),
    type: verdict.type,
    labels: issue.labels,
    catalog: facts,
    hitl: settings.labels.hitl,
    knownSizes: settings.sizes,
    batchSizes: settings.labels.batchSizes,
    runtime,
    modelIds:
      runtime === claudeCode.runtime && claudeModelIds(claudeCode.program),
  };
  const routed =
    settings.sizeFacet === null
      ? { facts: base, rules: settings.rules }
      : bySizeFacet(base, settings.rules, settings.sizeFacet, item);
  return { ...routed, needsFields };
}

/** Decode the host's raw tracker snapshot with the same facet values as get_issue. */
function withSnapshotFacets(
  issue: IssueFacts,
  { typeFacet, sizeFacet }: ReturnType<typeof readRouteSettings>,
  fields?: Readonly<Record<string, unknown>>,
): IssueFacts {
  const value = (facet: ResolvedFacet): string | null => {
    if (facet.store === "label") return labelCodec(facet).read(issue.labels);
    const raw =
      facet.store === "native" ? issue.nativeType : fields?.[facet.field ?? ""];
    return typeof raw === "string"
      ? (facet.map?.fromTracker(raw) ?? null)
      : null;
  };
  return {
    ...issue,
    ...(usable(typeFacet) ? { type: value(typeFacet) } : {}),
    ...(sizeFacet ? { size: value(sizeFacet) } : {}),
  };
}

/**
 * The facts and rules of a repository with a size facet: the item's size is
 * its facet's value, and every size the configuration lists, a raise list
 * included, is read as a size value or as the label of one. The facet's
 * values are sizes the repository knows, so a size its taxonomy declares
 * beyond the batchable ones raises by default.
 */
function bySizeFacet(
  facts: RouteFacts,
  rules: RoutingRules,
  slot: ResolvedFacet,
  issue: IssueFacts,
): { facts: RouteFacts; rules: RoutingRules } {
  // A size value as written, or the value whose label it is; else as written.
  const sizeValue = facetValueOf(slot);
  const item =
    issue.size === undefined
      ? issue.labels.map(sizeValue).filter((l) => slot.values.includes(l))
      : issue.size === null
        ? []
        : [issue.size];
  return {
    facts: {
      ...facts,
      knownSizes: [
        ...new Set([...facts.knownSizes.map(sizeValue), ...slot.values]),
      ],
      batchSizes: facts.batchSizes.map(sizeValue),
      sizes: item,
    },
    rules: {
      ...rules,
      raise: {
        ...rules.raise,
        sizes: rules.raise.sizes?.map(sizeValue) ?? null,
      },
    },
  };
}

export const main = (argv: string[]): Promise<number> =>
  printDerived("determine_route.ts", argv, async (issue) => {
    const { facts, rules } = await readInputs(issue);
    return deriveRoute(facts, rules);
  });

/** Compute the tier without starting an agent or opening the tracker. */
export async function snapshotTier([file]: string[]): Promise<number> {
  if (!file) return 2;
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  const issue = issueFacts(raw);
  if (typeof issue === "string") return 2;
  const values =
    raw && typeof raw === "object" && "issueFields" in raw
      ? raw.issueFields
      : undefined;
  const fields =
    values && typeof values === "object"
      ? Object.fromEntries(Object.entries(values))
      : undefined;
  const { facts, rules, needsFields } = await readInputs(
    issue,
    fields ? { fields } : {},
  );
  console.log(
    JSON.stringify(
      needsFields ? { needsFields } : { tier: deriveRoute(facts, rules).tier },
    ),
  );
  return 0;
}
