#!/usr/bin/env bun
/**
 * Propose a batch: turn an anchor (a change-area name, a repository path, an
 * epic or one issue) into a ranked batch of open small issues that one pull
 * request can close together, and into the list of issues held back and why.
 *
 * What the script mechanizes, because neither survives being left to an
 * agent's memory across a large pool:
 *
 *  1. **The solo-only exclusion.** An issue carrying a solo-only flag starts
 *     a review gate or a human step that applies to the whole pull request;
 *     batching one drags every other item through that gate, or parks all of
 *     them behind the one human. The check runs on the labels the tracker
 *     returned, fail-closed (`lib/eligibility.ts`).
 *  2. **Ownership.** An issue already assigned to someone else is spoken for,
 *     whether or not it has left the backlog.
 *  3. **The budget.** Points per size against a point budget, and an item
 *     limit, filled in rank order in one pass.
 *
 * Whether the proposed issues are one coherent change, whether the diff
 * stayed in budget and how to write the pull request stay in SKILL.md.
 *
 * Usage:
 *     bun candidates.ts <anchor> [--limit N] [--budget N] [--claimed K1,K2]
 *                       [--fixed K1,K2] [--catalog <path>] [--format table|json]
 *     bun candidates.ts --eligibility [--claimed K1,K2] [--catalog <path>] < issues.json
 *
 * `--fixed` proposes a batch a dispatcher launch named: only those issues,
 * each read by its key and counted as claimed, with the ones their size keeps
 * out listed as left for their own pickups, and, with fewer than two kept,
 * the one to work alone under the launch's `--missing-priority`
 * (`lib/fixed-batch.ts`).
 *
 * The eligibility mode reads issues on stdin, reads no tracker, and prints
 * one versioned JSON document: the effective policy and a verdict for each
 * issue, decided by the same `excludeReason` the proposal uses (SKILL.md §
 * The eligibility mode documents the format).
 *
 * Exit codes: 0 proposal or verdicts printed (a proposal may be empty);
 * 2 usage, an unusable anchor, or unreadable eligibility input;
 * 1 configuration, catalog or tracker error.
 */

import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { runMain, USAGE_EXIT } from "../../../../../plugin/shared/cli.ts";
import { Defect } from "../../../../../plugin/shared/errors.ts";
import {
  consumerRoot,
  readOverlay,
} from "../../../../../plugin/shared/consumer.ts";
import { parseArgs } from "../../../../../plugin/shared/pickup/cli.ts";
import { openTracker } from "../../shared/tracker/index.ts";
import { issueKeysOrNull } from "../../../../../plugin/shared/tracker/keys.ts";
import type {
  PoolIssue,
  Tracker,
} from "../../../../../plugin/shared/tracker/port.ts";
import {
  areasOf,
  type ChangeAreaCatalog,
} from "../../../../../plugin/shared/change-areas/change-areas-catalog.ts";
import { matchesGlob } from "../../../../../plugin/shared/glob.ts";
import {
  batchableSizeOf,
  describeReason,
  type Excluded,
  type ExclusionReason,
  excludeReason,
  isKnownAreaLabel,
  sanitizeForDisplay,
  soloFlagOf,
  stateStanding,
} from "./lib/eligibility.ts";
import {
  batchScreens,
  batchScreenAllowance,
  batchIssue,
  gapLines,
  type LabellingGap,
  readPool,
  toLabellingGaps,
  unrankedOf,
} from "./lib/gaps.ts";
import { anchorIssueKey } from "./lib/anchor-key.ts";
import { capCandidates } from "./lib/budget.ts";
import {
  type AloneChoice,
  aloneChoice,
  type LeftOut,
  leftOutLines,
  missingPriorityFlag,
  readSeedPool,
  leavesFixedBatch,
  splitFixed,
} from "./lib/fixed-batch.ts";
import { Refusal } from "./lib/errors.ts";
import {
  claimedSet,
  positiveInteger,
  readStdin,
  unique,
} from "./lib/cli-input.ts";
import { parsePoolIssues } from "./lib/pool-input.ts";
import {
  areaNamedBy,
  type BatchPolicy,
  catalogPath,
  policyFrom,
  readCatalog,
  verdictSizes,
} from "./lib/policy.ts";
import { parseMs } from "../../../../../plugin/shared/time.ts";

/**
 * The version of both JSON documents (the proposal and the eligibility
 * report). It changes when a field is removed or changes meaning; adding a
 * field keeps it. A reader refuses a version it does not know.
 */
const OUTPUT_VERSION = 1;

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface Candidate {
  identifier: string;
  title: string;
  url: string | null;
  size: string;
  /** What this issue costs against the point budget. */
  points: number;
  /** 0 = none, then 1 (urgent) to 4 (low). */
  priority: number;
  /** The type facet; `null` = none. */
  type: string | null;
  createdAt: string;
  /** At proposal time, the baseline the claim re-check compares ids against. */
  assignee: { id: string; name: string } | null;
  state: { id: string; name: string; type: string };
  labels: string[];
  score: number;
  /** The score's parts, in the order they were added. */
  reasons: string[];
}

export type AnchorKind = "area" | "path" | "epic" | "issue";

export interface Anchor {
  kind: AnchorKind;
  /** The anchor as given (a path normalized to the repository root). */
  input: string;
  /** Catalog areas the anchor resolved to; empty for an epic or an issue. */
  areas: string[];
  /** Area-naming labels: an issue must carry one to be in the pool. Empty for an epic. */
  poolLabels: string[];
  /** Shared area labels: each one an issue carries adds to its rank. */
  sharedLabels: string[];
}

export type { LabellingGap } from "./lib/gaps.ts";
export { capCandidates, fillBudget } from "./lib/budget.ts";
export { verdictSizes } from "./lib/policy.ts";

export interface Proposal {
  version: number;
  anchor: Anchor;
  /** The item limit. */
  limit: number;
  /** The point budget. */
  budget: number;
  /** The proposed issues' points; above `budget` only for a seed that alone costs more. */
  points: number;
  candidates: Candidate[];
  excluded: Excluded[];
  /** Under `--fixed`: the members their size leaves for their own pickups. */
  leftOut: LeftOut[];
  /** Under `--fixed`, with fewer than two kept: the member to work alone, or none. */
  alone?: AloneChoice;
  labellingGaps: LabellingGap[];
  /** Eligible issues left out by the item limit or the point budget. */
  overflow: number;
  warnings: string[];
}

export interface BuildOptions {
  limit: number;
  budget: number;
  claimed: ReadonlySet<string>;
  /** The members a dispatcher launch named, in its order: the proposal's whole scope. */
  fixed?: ReadonlySet<string>;
  /** Under `fixed`: the launch's `dispatch.missing_priority`, read from the default branch; `hold` when absent. */
  missingPriority?: AloneChoice["missingPriority"];
}

function refuse(message: string): never {
  throw new Refusal(message);
}

// ─────────────────────────────────────────────────────────────────────────────
// Ranking and the budget
// ─────────────────────────────────────────────────────────────────────────────

const lower = (labels: readonly string[]) => labels.map((l) => l.toLowerCase());

/**
 * An eligible issue's score; higher is batched sooner. The weights say what
 * makes an issue cheap to land beside the others: it is small, it is work
 * already owed from a review, and it shares the anchor's wider area, so one
 * review pass covers it.
 */
function score(
  issue: PoolIssue,
  policy: BatchPolicy,
  sharedLabels: readonly string[],
): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let total = 0;
  const size = batchableSizeOf(issue, policy);
  if (size === null)
    throw new Defect(
      `${issue.identifier} has no batchable size; only issues excludeReason admitted may be ranked`,
    );
  const sizeScore = policy.ranking.sizes[size] ?? 0;
  total += sizeScore;
  reasons.push(`${size} (+${sizeScore})`);

  if (lower(issue.labels).includes(policy.followupLabel.toLowerCase())) {
    total += policy.ranking.provenance;
    reasons.push(`review follow-up (+${policy.ranking.provenance})`);
  }

  const own = lower(issue.labels);
  const shared = sharedLabels.filter((l) => own.includes(l.toLowerCase()));
  if (shared.length > 0) {
    const boost = shared.length * policy.ranking.sharedAreaLabel;
    total += boost;
    reasons.push(`shares ${shared.join(", ")} (+${boost})`);
  }
  return { score: total, reasons };
}

/** Urgent first, no priority last. */
const priorityOrder = (p: number) => (p === 0 ? 5 : p);

/**
 * Higher score first; ties to the tracker's priority, then the older issue,
 * then the key in text order, so the input order never decides which issue
 * fits the budget.
 */
function compareCandidates(a: Candidate, b: Candidate): number {
  return (
    b.score - a.score ||
    priorityOrder(a.priority) - priorityOrder(b.priority) ||
    parseMs(a.createdAt) - parseMs(b.createdAt) ||
    (a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0)
  );
}

export function rank(
  issues: readonly PoolIssue[],
  policy: BatchPolicy,
  sharedLabels: readonly string[],
): Candidate[] {
  return issues
    .map((issue) => {
      const { score: s, reasons } = score(issue, policy, sharedLabels);
      const size = batchableSizeOf(issue, policy) as string;
      return {
        identifier: issue.identifier,
        title: issue.title,
        url: issue.url,
        size,
        points: policy.sizePoints[size] ?? 0,
        priority: issue.priority,
        type: issue.type,
        createdAt: issue.createdAt,
        assignee: issue.assignee,
        state: issue.state,
        labels: [...issue.labels].sort(),
        score: s,
        reasons,
      };
    })
    .sort(compareCandidates);
}

// ─────────────────────────────────────────────────────────────────────────────
// Anchors
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Labels that name one of `areas` (`do_item.agents.codearea_areas`): as the
 * catalog spells them where an area lists the label under `tracker.labels`,
 * else as the configuration does.
 */
function areaNamingLabels(
  areas: readonly string[],
  catalog: ChangeAreaCatalog,
  policy: BatchPolicy,
): string[] {
  const spelled = new Map<string, string>();
  for (const area of areas)
    for (const label of catalog.get(area)?.trackerLabels ?? [])
      spelled.set(label.toLowerCase(), label);
  const out = new Set<string>();
  for (const [label, named] of Object.entries(policy.areaNaming))
    if (areas.includes(named))
      out.add(spelled.get(label) ?? policy.areaNamingSpelling[label] ?? label);
  return [...out].sort();
}

/** The areas' other tracker labels: shared with other areas, they only add rank. */
function sharedAreaLabels(
  areas: readonly string[],
  catalog: ChangeAreaCatalog,
  naming: readonly string[],
): string[] {
  const named = lower(naming);
  const out = new Set<string>();
  for (const area of areas)
    for (const label of catalog.get(area)?.trackerLabels ?? [])
      if (!named.includes(label.toLowerCase())) out.add(label);
  return [...out].sort();
}

/**
 * A path as the catalog's globs see it: relative to the repository root,
 * forward slashes, no leading `./`. An absolute path outside the repository
 * is left as given, so it matches nothing rather than another path.
 */
export function normalizeRepoPath(input: string, root: string): string {
  let path = input.split(sep).join("/");
  if (isAbsolute(input)) {
    // Containment is decided on the native path, and only the platform's own
    // separator becomes `/`: on POSIX a backslash is part of a name.
    const rel = relative(root, input);
    path =
      rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)
        ? path
        : rel.split(sep).join("/");
  }
  return path.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
}

/**
 * The areas a path anchor belongs to: those whose own globs match it,
 * directly. A directory matches no `dir/**` glob by itself, so a directory on
 * disk (or a path that matched nothing) is also tried as the parent of a
 * file, which also finds a narrower area that holds only its descendants.
 */
function pathAreas(
  path: string,
  catalog: ChangeAreaCatalog,
  root: string,
): string[] {
  const areas = new Set(areasOf(path, catalog));
  let isDirectory = false;
  try {
    isDirectory = statSync(resolve(root, path)).isDirectory();
  } catch {
    // Not on disk: only the literal match and the probe below apply.
  }
  if (isDirectory || areas.size === 0)
    for (const [key, area] of catalog)
      if (area.globs.some((g) => globMayMatchUnder(path, g))) areas.add(key);
  return [...areas].sort();
}

/**
 * Whether `glob` could match a path strictly below the directory `dir`:
 * each of the directory's segments must match the glob's segment at that
 * depth, a `**` segment matches whatever follows, and the glob must reach
 * deeper than the directory. A glob whose braces span a `/` cannot be split
 * into segments, so it is taken to match: an area wrongly counted in only
 * widens the flag refusal, while one wrongly left out could admit a flagged
 * area's issues.
 */
export function globMayMatchUnder(dir: string, glob: string): boolean {
  if (/\{[^}]*\/[^}]*\}/.test(glob)) return true;
  const dirSegments = dir === "" ? [] : dir.split("/");
  const globSegments = glob.split("/");
  for (const [i, segment] of dirSegments.entries()) {
    const g = globSegments[i];
    if (g === undefined) return false;
    if (g === "**") return true;
    if (!matchesGlob(segment, g)) return false;
  }
  return globSegments.length > dirSegments.length;
}

/**
 * Resolve an area name or a repository path against the catalog. Refuses an
 * anchor whose areas carry a solo-only flag themselves (every change there
 * carries it, so no batch is possible) and one with no label naming the
 * area (its shared labels alone would select issues from unrelated areas).
 */
function resolveStaticAnchor(
  input: string,
  catalog: ChangeAreaCatalog,
  policy: BatchPolicy,
  root: string,
): Anchor {
  const direct = catalog.has(input);
  const path = direct ? input : normalizeRepoPath(input, root);
  const areas = direct ? [input] : pathAreas(path, catalog, root);
  if (areas.length === 0)
    refuse(
      `anchor "${input}" is neither a catalog area, a path in any area, nor an issue key.\n  known areas: ${[...catalog.keys()].sort().join(", ")}`,
    );
  const flags = [
    ...new Set(
      areas.flatMap((a) =>
        (catalog.get(a)?.flags ?? []).filter(
          (f) => soloFlagOf([f], policy) !== null,
        ),
      ),
    ),
  ].sort();
  if (flags.length > 0)
    refuse(
      `anchor "${input}" resolves to ${areas.join(", ")}, which the catalog flags ${flags.join(", ")}: every change there carries the flag, so no batch is possible. Work these issues one at a time with /jig:do-item.`,
    );
  const poolLabels = areaNamingLabels(areas, catalog, policy);
  if (poolLabels.length === 0)
    refuse(
      `no label names ${areas.join(", ")}: their tracker labels (${areas.flatMap((a) => catalog.get(a)?.trackerLabels ?? []).join(", ") || "none"}) are shared with other areas, so a pool of them would hold unrelated issues. Map an area-naming label to the area in do_item.agents.codearea_areas, or anchor on an issue or an epic.`,
    );
  return {
    kind: direct ? "area" : "path",
    input: path,
    areas,
    poolLabels,
    sharedLabels: sharedAreaLabels(areas, catalog, poolLabels),
  };
}

/** The message for a seed issue that may not join a batch itself. */
function seedRefusal(
  key: string,
  reason: ExclusionReason,
  policy: BatchPolicy,
): string {
  const alone = `Work ${key} alone with /jig:do-item, or anchor on its area or path to see its siblings.`;
  switch (reason.kind) {
    case "already-assigned":
      return `${key} is ${describeReason(reason, policy)}. Pass --claimed ${key} if it is already yours, or anchor on its area or path to see its siblings.`;
    case "urgent":
      return `${key} is urgent: a batch shares its slowest issue's fate, so urgent work is not batched, as an item or as an anchor. Work it alone with /jig:do-item.`;
    case "already-started":
      return `${key} is ${describeReason(reason, policy)}. Pass --claimed ${key} if you are already working it, or anchor on its area or path to see its siblings.`;
    default:
      return `${key} cannot join a batch itself (${describeReason(reason, policy)}), so a batch built around it would drop it. ${alone}`;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Pool reads and assembly
// ─────────────────────────────────────────────────────────────────────────────

export function buildProposal(
  anchor: Anchor,
  issues: readonly PoolIssue[],
  policy: BatchPolicy,
  opts: BuildOptions,
  warnings: string[],
  sizeGaps: readonly PoolIssue[],
): Proposal {
  const parts = splitFixed(issues, policy, opts);
  const ranked = rank(parts.eligible, policy, anchor.sharedLabels);
  // An issue held back for no priority is a labelling gap, not a refusal.
  const unranked = unrankedOf(issues, parts.excluded);
  const excluded = parts.excluded.filter(
    (e) => e.reason.kind !== "no-priority",
  );
  const { gaps, unreadable } = toLabellingGaps(sizeGaps, unranked, policy);
  if (unreadable > 0)
    warnings.push(
      `${unreadable} issue(s) matching the anchor came back with truncated labels: whether they carry a priority and a size is unknown, and they appear in no list below`,
    );
  const seed = anchor.kind === "issue" ? anchor.input : null;
  const candidates = capCandidates(ranked, opts, seed);
  const points = candidates.reduce((sum, c) => sum + c.points, 0);
  if (points > opts.budget)
    warnings.push(
      `the anchor issue ${anchor.input} alone costs more than the ${opts.budget}-point budget; it is proposed anyway, since it is the issue this run was invoked for`,
    );
  const alone = aloneChoice(candidates, parts.leftOut, opts);
  return {
    version: OUTPUT_VERSION,
    anchor,
    limit: opts.limit,
    budget: opts.budget,
    points,
    candidates,
    excluded,
    leftOut: parts.leftOut,
    ...(alone === null ? {} : { alone }),
    labellingGaps: gaps,
    overflow: ranked.length - candidates.length,
    warnings,
  };
}

/**
 * Refuse a seed whose own labels, priority or state already rule out a
 * batch around it, whether it is an epic or a single issue.
 */
function refuseUnusableSeed(
  key: string,
  seed: PoolIssue,
  policy: BatchPolicy,
): void {
  if (seed.truncated.length > 0)
    refuse(
      `${key}'s labels did not come back in full, so its own flags and area cannot be trusted. Work it alone with /jig:do-item.`,
    );
  const flag = soloFlagOf(seed.labels, policy);
  if (flag !== null)
    refuse(
      `${key} carries the solo-only flag ${flag}: it never joins a batch, as an anchor or as an item. Work it alone with /jig:do-item.`,
    );
  if (seed.priority === 1) refuse(seedRefusal(key, { kind: "urgent" }, policy));
  if (stateStanding(seed.state, policy) === "closed")
    refuse(
      `${key} is already ${seed.state.name}: nothing to batch. Anchor on an open issue.`,
    );
}

/**
 * The area-naming labels a single-issue seed's pool is read by, after
 * refusing a seed that cannot join its own batch.
 */
function seedPoolLabels(
  key: string,
  seed: PoolIssue,
  policy: BatchPolicy,
  opts: BuildOptions,
): string[] {
  if (seed.hasOpenChildren)
    refuse(
      `${key} has open children but no ${policy.epicLabel} label: a batch would resolve only its children and leave ${key} itself open. Label it ${policy.epicLabel} if it is a container, or close its children first.`,
    );
  const poolLabels = seed.labels
    .filter((l) => areaNamedBy(policy, l) !== undefined)
    .sort();
  if (poolLabels.length === 0)
    refuse(
      `${key} carries no area-naming label (do_item.agents.codearea_areas), so there is no area to batch it in. Label it, or anchor on an area, a path or its epic.`,
    );
  // The seed must pass the check every pool member passes, with the same
  // claimed set: the pool partition must agree on it, or a seed that passed
  // here could still be held back there and silently vanish.
  const reason = excludeReason(seed, policy, opts);
  const leftOut =
    opts.fixed !== undefined && reason !== null && leavesFixedBatch(reason);
  if (reason !== null && !leftOut) refuse(seedRefusal(key, reason, policy));
  return poolLabels;
}

async function runIssueAnchor(
  tracker: Tracker,
  catalog: ChangeAreaCatalog | null,
  policy: BatchPolicy,
  requested: string,
  opts: BuildOptions,
): Promise<Proposal> {
  const warnings: string[] = [];
  const allowance = batchScreenAllowance();
  const seed = await batchIssue(tracker, policy, requested, allowance);
  if (seed === null) refuse(`issue ${requested} not found`);
  // The tracker's own spelling of the key, so a key typed in lower case
  // still pins the seed and names it in the proposal.
  const key = seed.identifier;
  if (opts.fixed?.has(key) === false)
    refuse(`${key} is not among the --fixed keys`);
  refuseUnusableSeed(key, seed, policy);

  if (seed.isEpic && opts.fixed === undefined) {
    const anchor: Anchor = {
      kind: "epic",
      input: key,
      areas: [],
      poolLabels: [],
      sharedLabels: seed.labels
        .filter((l) => isKnownAreaLabel(l, policy))
        .sort(),
    };
    // No gap read: the children are read whatever their size, so one with
    // no size is held back in `excluded`, naming the size to set.
    const kids = await tracker.openChildren(key);
    const checked = batchScreens(tracker, policy, kids, allowance, warnings);
    return buildProposal(anchor, await checked, policy, opts, warnings, []);
  }

  const poolLabels = seedPoolLabels(key, seed, policy, opts);
  const named = poolLabels.flatMap((l) => areaNamedBy(policy, l) ?? []);
  const areas = [...new Set(named)];
  const anchor: Anchor = {
    kind: "issue",
    input: key,
    areas: [],
    poolLabels,
    sharedLabels:
      catalog === null ? [] : sharedAreaLabels(areas, catalog, poolLabels),
  };
  const read = { key, poolLabels, policy, warnings, allowance };
  const { issues, sizeGaps } = await readSeedPool(tracker, opts.fixed, read);
  // The seed is kept whether or not the pool read returned it.
  const pool = unique([seed, ...issues.filter((i) => i.identifier !== key)]);
  return buildProposal(anchor, pool, policy, opts, warnings, sizeGaps);
}

/** Resolve the anchor, read its pool through the tracker, and propose a batch. */
export async function run(
  tracker: Tracker,
  catalog: ChangeAreaCatalog | null,
  policy: BatchPolicy,
  anchorInput: string,
  opts: BuildOptions,
  root: string = consumerRoot(),
  keys = issueKeysOrNull(),
): Promise<Proposal> {
  const key = anchorIssueKey(anchorInput, catalog, root, keys);
  if (key !== null) return runIssueAnchor(tracker, catalog, policy, key, opts);
  if (opts.fixed !== undefined)
    refuse("--fixed needs an issue's key as its anchor");
  if (catalog === null)
    refuse(
      "drive.change_areas_catalog is not set: an area or path anchor needs the change-area catalog. Anchor on an issue or an epic, or declare the catalog.",
    );
  const anchor = resolveStaticAnchor(anchorInput, catalog, policy, root);
  const warnings: string[] = [];
  const { issues, sizeGaps } = await readPool(
    tracker,
    anchor.poolLabels,
    policy,
    warnings,
  );
  return buildProposal(
    anchor,
    unique(issues),
    policy,
    opts,
    warnings,
    sizeGaps,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// The eligibility mode
// ─────────────────────────────────────────────────────────────────────────────

export interface Verdict {
  identifier: string;
  eligible: boolean;
  /** The batchable size and its points; `null` when the issue is not eligible. */
  size: string | null;
  points: number | null;
  /** Why the issue is held back; `null` when it is eligible. */
  reason: ExclusionReason | null;
  /** The reason as a person reads it; `null` when eligible. */
  message: string | null;
}

export interface EligibilityReport {
  version: number;
  policy: {
    facets: boolean;
    typeFacet: boolean;
    batchSizes: string[];
    sizes: string[] | null;
    sizePoints: Record<string, number>;
    pointBudget: number;
    maxItems: number;
    soloFlags: string[];
    soloFlagPrefixes: string[];
    epicLabel: string;
    followupLabel: string;
    repoLabel: string | null;
    repoLabels: string[];
    typeLabels: string[] | null;
    contextPrefixes: string[] | null;
    areaLabelPrefixes: string[];
    areaFlags: Record<string, string[]>;
    stateNames: Record<string, string>;
    knownAreaLabels: string[];
    knownContextLabels: string[];
    knownSizes: string[];
    ranking: {
      sizes: Record<string, number>;
      provenance: number;
      sharedAreaLabel: number;
    };
  };
  verdicts: Verdict[];
}

/** The verdict for each issue, in input order, with the policy it was decided under. */
export function eligibilityReport(
  issues: readonly PoolIssue[],
  policy: BatchPolicy,
  claimed: ReadonlySet<string>,
): EligibilityReport {
  return {
    version: OUTPUT_VERSION,
    policy: {
      facets: policy.facets,
      typeFacet: policy.typeFacet,
      batchSizes: policy.batchSizes,
      sizes: policy.sizes,
      sizePoints: { ...policy.sizePoints },
      pointBudget: policy.pointBudget,
      maxItems: policy.maxItems,
      soloFlags: policy.soloFlags,
      soloFlagPrefixes: policy.soloFlagPrefixes,
      epicLabel: policy.epicLabel,
      followupLabel: policy.followupLabel,
      repoLabel: policy.repoLabelImplied ? null : policy.repoLabel,
      repoLabels: policy.repoLabels,
      typeLabels: policy.typeLabels,
      contextPrefixes: policy.contextPrefixes,
      areaLabelPrefixes: policy.areaLabelPrefixes,
      areaFlags: Object.fromEntries(
        Object.entries(policy.areaFlags).map(([a, f]) => [a, [...f]]),
      ),
      stateNames: { ...policy.stateNames },
      knownAreaLabels: policy.knownAreaLabels,
      knownContextLabels: policy.knownContextLabels,
      knownSizes: policy.knownSizes,
      ranking: { ...policy.ranking, sizes: { ...policy.ranking.sizes } },
    },
    verdicts: issues.map((issue) => {
      const reason = excludeReason(issue, policy, { claimed });
      const size = reason === null ? batchableSizeOf(issue, policy) : null;
      return {
        identifier: issue.identifier,
        eligible: reason === null,
        size,
        points: size === null ? null : (policy.sizePoints[size] ?? 0),
        reason,
        message: reason === null ? null : describeReason(reason, policy),
      };
    }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Rendering
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The fields the claim re-check compares, in the order the line prints them.
 * Ids sit beside names: a state or a person can be renamed, and two can share
 * a name. Every field prints even when empty, so two runs never differ by
 * layout alone.
 */
const REVALIDATION_FIELDS: ReadonlyArray<{
  key: string;
  render: (c: Candidate, policy: BatchPolicy) => string;
}> = [
  {
    key: "state",
    render: (c) =>
      `state: ${sanitizeForDisplay(c.state.name)} <${sanitizeForDisplay(c.state.id)}>`,
  },
  {
    key: "assignee",
    render: (c) =>
      `assignee: ${
        c.assignee === null
          ? "(unassigned)"
          : `${sanitizeForDisplay(c.assignee.name)} <${sanitizeForDisplay(c.assignee.id)}>`
      }`,
  },
  { key: "priority", render: (c) => `priority: ${priorityName(c.priority)}` },
  { key: "size", render: (c) => `size: ${sanitizeForDisplay(c.size)}` },
  {
    key: "type",
    render: (c, p) =>
      `type: ${listed(p.typeFacet ? (c.type === null ? [] : [c.type]) : c.labels.filter((l) => p.typeLabels !== null && lower(p.typeLabels).includes(l.toLowerCase())))}`,
  },
  {
    key: "repo",
    render: (c, p) =>
      `repo: ${listed(c.labels.filter((l) => lower(p.repoLabels).includes(l.toLowerCase())))}`,
  },
  {
    key: "context",
    render: (c, p) => `context: ${listed(contextLabels(c.labels, p))}`,
  },
];

/** The tracker's priority scale: 0 none, then 1 (urgent) to 4 (low). */
const PRIORITY_NAMES = ["none", "urgent", "high", "medium", "low"];

function priorityName(priority: number): string {
  return `${priority} (${PRIORITY_NAMES[priority] ?? "unknown"})`;
}

export const REVALIDATION_FIELD_KEYS: readonly string[] =
  REVALIDATION_FIELDS.map((f) => f.key);

function listed(labels: readonly string[]): string {
  return [...labels].map(sanitizeForDisplay).sort().join(", ") || "(none)";
}

/** The context labels (`review.taxonomy.context_prefixes`), else the known area labels. */
function contextLabels(
  labels: readonly string[],
  policy: BatchPolicy,
): string[] {
  return labels.filter((l) =>
    policy.contextPrefixes === null
      ? isKnownAreaLabel(l, policy)
      : policy.contextPrefixes.some((p) => l.startsWith(p)),
  );
}

export function revalidationLine(c: Candidate, policy: BatchPolicy): string {
  return REVALIDATION_FIELDS.map((f) => f.render(c, policy)).join(" | ");
}

/** Printed under each issue of a verdict size; SKILL.md step 2 owns the verdict. */
export function verdictPrompt(size: string): string {
  return `${size}: step 2 verdict required: re-size it (fix the label) | keep it in the batch | leave it for its own pull request`;
}

const show = (labels: readonly string[]) =>
  labels.map(sanitizeForDisplay).join(", ");

function anchorLines(p: Proposal): string[] {
  const areas =
    p.anchor.areas.length > 0 ? ` → areas: ${p.anchor.areas.join(", ")}` : "";
  return [
    `Anchor: ${sanitizeForDisplay(p.anchor.input)} (${p.anchor.kind})${areas}`,
    `Pool labels: ${show(p.anchor.poolLabels) || "(the epic's open children)"}`,
    ...(p.anchor.sharedLabels.length > 0
      ? [`Rank boosts: ${show(p.anchor.sharedLabels)}`]
      : []),
    "",
  ];
}

function candidateLines(c: Candidate, policy: BatchPolicy): string[] {
  // Area labels on the row itself, so the step 2 check sees a batch that
  // spans several areas without the JSON form.
  const area = c.labels.filter((l) => isKnownAreaLabel(l, policy));
  return [
    `  ${sanitizeForDisplay(c.identifier)}  [${sanitizeForDisplay(c.size)}, ${c.points} pt] ${sanitizeForDisplay(c.title)}  (${show(area) || "no area label"})`,
    `      score ${c.score}: ${c.reasons.map(sanitizeForDisplay).join("; ")}`,
    `      ${revalidationLine(c, policy)}`,
    ...(verdictSizes(policy).includes(c.size)
      ? [`      ${verdictPrompt(c.size)}`]
      : []),
  ];
}

function batchLines(p: Proposal, policy: BatchPolicy): string[] {
  const out =
    p.candidates.length === 0
      ? ["No batchable candidates."]
      : [
          `Proposed batch (${p.points}/${p.budget} points, ${p.candidates.length}/${p.limit} items):`,
          ...p.candidates.flatMap((c) => candidateLines(c, policy)),
        ];
  if (p.overflow > 0)
    out.push(
      "",
      `${p.overflow} further eligible issue(s) beyond the item limit or the point budget.`,
    );
  return out;
}

function heldBackLines(p: Proposal, policy: BatchPolicy): string[] {
  if (p.excluded.length === 0) return [];
  return [
    "",
    "Held back:",
    ...p.excluded.map(
      (e) =>
        `  ${sanitizeForDisplay(e.identifier)}  ${describeReason(e.reason, policy)}`,
    ),
  ];
}

export function renderTable(p: Proposal, policy: BatchPolicy): string {
  return [
    ...anchorLines(p),
    ...batchLines(p, policy),
    ...leftOutLines(p.leftOut, p.alone),
    ...heldBackLines(p, policy),
    ...gapLines(p.labellingGaps, policy),
    ...p.warnings.flatMap((w) => ["", `WARNING: ${sanitizeForDisplay(w)}`]),
  ].join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────────────────────

const USAGE = `usage: candidates.ts <anchor> [--limit N] [--budget N] [--claimed K1,K2] [--fixed K1,K2 [--missing-priority hold|start]] [--catalog <path>] [--format table|json]
       candidates.ts --eligibility [--claimed K1,K2] [--catalog <path>]   (issues as a JSON array on stdin)

  <anchor>  a change-area name, a repository path, an epic's key or one issue's key`;

/** Print the verdicts for the issues on stdin. */
async function eligibilityCommand(
  policy: BatchPolicy,
  claimed: ReadonlySet<string>,
): Promise<number> {
  let issues: PoolIssue[];
  try {
    issues = parsePoolIssues(JSON.parse(await readStdin()), {
      epic: policy.epicLabel,
      epicTypes: policy.epicTypes,
    });
  } catch (err) {
    throw new Refusal(
      `unreadable eligibility input: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  console.log(formatJson(eligibilityReport(issues, policy, claimed)));
  return 0;
}

/** Read the anchor's pool through the tracker and print the proposal. */
async function proposalCommand(
  values: ReadonlyMap<string, string>,
  anchor: string,
  catalog: ChangeAreaCatalog | null,
  policy: BatchPolicy,
  claimed: ReadonlySet<string>,
  tracker: () => Tracker,
): Promise<number> {
  const format = values.get("format") ?? "table";
  if (format !== "table" && format !== "json")
    throw new Refusal(`--format must be table or json, got "${format}"`);
  const fixed = values.has("fixed")
    ? claimedSet(values.get("fixed"))
    : undefined;
  if (fixed?.size === 0) throw new Refusal(`--fixed names no key\n${USAGE}`);
  const missingPriority = missingPriorityFlag(
    values.get("missing-priority"),
    fixed,
  );
  const count = (flag: string, fallback: number) =>
    positiveInteger(values.get(flag), flag, fallback, USAGE);
  const limits = {
    limit: count("limit", policy.maxItems),
    budget: count("budget", policy.pointBudget),
    claimed: new Set([...claimed, ...(fixed ?? [])]),
    ...(fixed === undefined ? {} : { fixed, missingPriority }),
  };
  const proposal = await run(tracker(), catalog, policy, anchor, limits);
  console.log(
    format === "json" ? formatJson(proposal) : renderTable(proposal, policy),
  );
  return 0;
}

/** The proposal's valued flags. */
const PROPOSAL_VALUES =
  "limit budget claimed fixed missing-priority catalog format".split(" ");

/** Run the command line; `tracker` opens the configured tracker unless a caller supplies its own. */
export async function main(
  argv: string[],
  tracker: () => Tracker = openTracker,
): Promise<number> {
  const eligibility = argv.includes("--eligibility");
  const parsed = parseArgs(argv, {
    flags: ["eligibility"],
    values: eligibility ? ["claimed", "catalog"] : PROPOSAL_VALUES,
    usage: USAGE,
    noPositional: eligibility,
  });
  if (!parsed.ok) {
    console.error(parsed.message);
    return 2;
  }
  const { values, positional } = parsed.args;
  try {
    const overlay = readOverlay();
    const catalog = readCatalog(catalogPath(overlay, values.get("catalog")));
    const policy = policyFrom(overlay, catalog);
    const claimed = claimedSet(values.get("claimed"));
    return eligibility
      ? await eligibilityCommand(policy, claimed)
      : await proposalCommand(
          values,
          positional,
          catalog,
          policy,
          claimed,
          tracker,
        );
  } catch (err) {
    console.error(
      `work-batch: ${err instanceof Error ? err.message : String(err)}`,
    );
    return err instanceof Refusal ? USAGE_EXIT : 1;
  }
}

if (import.meta.main) runMain("work-batch", () => main(process.argv.slice(2)));
