/**
 * Derive a pickup candidate's complexity tier (`simple`, `standard`, or
 * `complex`) before account admission, using the same rules as `do-item`'s
 * `determine_route.ts`.
 *
 * A `work_batch` pickup starts at `standard` and elevates if any batch
 * member derives a higher tier (`complex`). When routing configuration, a
 * size facet's label taxonomy or a declared change-area catalog cannot be
 * read, derivation fails closed to `complex` so an unread rule never routes
 * complex work onto a lower-tier account; the reason is logged and travels
 * with the tier.
 */
import { join, relative as relativePath, resolve } from "node:path";
import { failureFields } from "../../shared/errors.ts";
import { log } from "../../shared/log.ts";
import { Defect } from "../../shared/outcome.ts";
import { parseAgentRouting } from "../../skills/do-item/scripts/determine_agent.ts";
import {
  bySizeFacet,
  CatalogFieldError,
  type CatalogFacts,
  catalogFacts,
  deriveRoute,
  readRouteSettings,
  type RouteFacts,
} from "../../skills/do-item/scripts/determine_route.ts";
import {
  deriveType,
  type TitleConvention,
} from "../../skills/do-item/scripts/determine_type.ts";
import { TIERS, type Tier } from "../../skills/do-item/scripts/lib/routing.ts";
import { parseWorkTypes } from "../../skills/do-item/scripts/lib/work-types.ts";
import {
  type ChangeAreaCatalog,
  loadCatalogFile,
} from "../../skills/drive-pr/scripts/lib/change-areas-catalog.ts";
import { baseBranch } from "../../skills/drive-pr/scripts/lib/overlay.ts";
import { detectTitleFormat } from "../../skills/drive-pr/scripts/lib/pr-conventions.ts";
import { parsePrPolicy } from "../../skills/drive-pr/scripts/lib/pr-policy.ts";
import type { ReadRecord } from "./launches.ts";
import { batchItemsOf } from "./queue-batch.ts";
import { configuredCatalog, repositoryPath } from "./sources/contention.ts";
import type { Action, WantedItem } from "./types.ts";

/** Minimal issue facts needed to derive a pickup's complexity tier. */
export interface PickupTierIssue {
  type?: string | null;
  size?: string | null;
  labels: string[];
  title: string;
  nativeType?: string | null;
}

/** Repository context for deriving complexity tiers. */
export interface PickupTierOptions {
  values?: Record<string, unknown> | undefined;
  root?: string | undefined;
  defaultBranch?: string | undefined;
  /**
   * Pre-loaded change-area catalog from the repository's default branch.
   * When supplied (`!== undefined`), local disk is never read as a fallback;
   * `null` means the default-branch catalog was not read and fails closed.
   */
  catalog?: ChangeAreaCatalog | null | undefined;
}

/** A derived tier; `why` is set when an unreadable rule forced `complex`. */
export interface TierVerdict {
  tier: Tier;
  why: string | null;
}

/** Derives tiers for one repository's tick, reading its rules once. */
export interface TierReader {
  tier(issue: PickupTierIssue): Promise<TierVerdict>;
  /** A `work_batch` pickup: `standard`, or `complex` if any member is. */
  batch(issues: readonly PickupTierIssue[]): Promise<TierVerdict>;
}

/** Strictest complexity tier in `tiers`, defaulting to `simple` when empty. */
function maxTier(tiers: readonly Tier[]): Tier {
  let highest = 0;
  for (const tier of tiers) {
    const idx = TIERS.indexOf(tier);
    if (idx > highest) highest = idx;
  }
  return TIERS[highest] as Tier;
}

function isBug(error: unknown): boolean {
  return (
    error instanceof Defect ||
    error instanceof TypeError ||
    error instanceof ReferenceError ||
    error instanceof RangeError
  );
}

/** A rule that cannot be read, so the tier is `complex`. */
interface Unread {
  unread: string;
  cause?: unknown;
}

const isUnread = (value: unknown): value is Unread =>
  typeof value === "object" && value !== null && "unread" in value;

const said = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function resolveCatalog(
  config: Record<string, unknown>,
  options: PickupTierOptions,
): ChangeAreaCatalog | "none" | Unread {
  const configured = configuredCatalog(config);
  if (configured === null) return "none";
  const relative = repositoryPath(configured);
  if (!relative.ok) return { unread: relative.failure.reason };
  if (options.catalog === null)
    return {
      unread:
        "the default-branch change-area catalog was not read this tick, or does not parse",
    };
  if (options.catalog !== undefined) return options.catalog;
  if (options.root === undefined)
    return { unread: "no change-area catalog or repository root was supplied" };
  return localCatalog(options.root, relative.value);
}

/** The catalog a checkout holds at `path`, for a caller with no default-branch copy. */
function localCatalog(root: string, path: string): ChangeAreaCatalog | Unread {
  const rootDir = resolve(root);
  const fullPath = resolve(join(rootDir, path));
  const rel = relativePath(rootDir, fullPath);
  if (rel === "" || rel.startsWith("..") || /^[A-Za-z]:/.test(rel))
    return { unread: "the change-area catalog path escapes the repository" };
  try {
    return loadCatalogFile(fullPath);
  } catch (error) {
    if (isBug(error)) throw error;
    return {
      unread: `the change-area catalog cannot be loaded: ${said(error)}`,
      cause: error,
    };
  }
}

/** The repository's routing settings, as `do-item` reads them. */
function readTierConfig(
  config: Record<string, unknown>,
  options: PickupTierOptions,
) {
  try {
    const workTypes = parseWorkTypes(config);
    const policy = parsePrPolicy(config);
    const agentRouting = parseAgentRouting(config);
    const settings = readRouteSettings(config, workTypes, options.root ?? null);
    if (settings.sizeProblem !== null)
      return { unread: settings.sizeProblem } satisfies Unread;
    return { workTypes, policy, ...settings, agentRouting };
  } catch (error) {
    if (isBug(error)) throw error;
    return {
      unread: `the routing configuration cannot be read: ${said(error)}`,
      cause: error,
    } satisfies Unread;
  }
}

/** The title convention a type without a label is read from. */
async function conventionOf(
  policy: ReturnType<typeof parsePrPolicy>,
  options: PickupTierOptions,
): Promise<TitleConvention> {
  if (options.root === undefined)
    return {
      value: policy.titleFormat ?? "conventional",
      source:
        policy.titleFormat === null ? "default" : "pull_requests.title_format",
    };
  const trunk =
    policy.titleFormat === null
      ? (options.defaultBranch ?? (await baseBranch(options.root)))
      : null;
  return detectTitleFormat(
    options.root,
    policy,
    trunk === null ? null : `origin/${trunk}`,
  );
}

/** The catalog's facts for one item's labels; none without a catalog. */
function itemFacts(
  catalog: ChangeAreaCatalog | "none",
  labels: string[],
  agentRouting: ReturnType<typeof parseAgentRouting>,
): CatalogFacts | Unread {
  if (catalog === "none") return { flags: [], reviews: [] };
  try {
    return catalogFacts(catalog, labels, agentRouting.codeareaAreas);
  } catch (error) {
    if (!(error instanceof CatalogFieldError)) throw error;
    return { unread: error.message, cause: error };
  }
}

/**
 * The facts and rules sized as `determine_route.ts` sizes them: a size facet
 * gives the item's size. Without one, a size the tracker gave stands in for
 * the size labels.
 */
function sized(
  base: RouteFacts,
  {
    sizeFacet,
    rules,
  }: Pick<ReturnType<typeof readRouteSettings>, "sizeFacet" | "rules">,
  issue: PickupTierIssue,
) {
  if (sizeFacet === null)
    return {
      facts: issue.size ? { ...base, sizes: [issue.size] } : base,
      rules,
    };
  return bySizeFacet(base, rules, sizeFacet, {
    ...issue,
    type: issue.type ?? null,
    nativeType: issue.nativeType ?? null,
  });
}

/**
 * A reader of one repository's tiers: its settings, catalog and title
 * convention are read on first use and kept. Each reason for failing closed
 * is logged once.
 */
export function tierReader(options: PickupTierOptions = {}): TierReader {
  const config = options.values ?? {};
  const logged = new Set<string>();
  const complex = ({ unread, cause }: Unread): TierVerdict => {
    if (!logged.has(unread)) {
      logged.add(unread);
      log.warn("pickup tier is taken as complex: a rule cannot be read", {
        root: options.root,
        reason: unread,
        ...(cause === undefined ? {} : failureFields(cause)),
      });
    }
    return { tier: "complex", why: unread };
  };

  let settings: ReturnType<typeof readTierConfig> | undefined;
  let catalog: ReturnType<typeof resolveCatalog> | undefined;
  let convention: Promise<TitleConvention> | undefined;

  const tier = async (issue: PickupTierIssue): Promise<TierVerdict> => {
    settings ??= readTierConfig(config, options);
    if (isUnread(settings)) return complex(settings);
    const read = settings;
    catalog ??= resolveCatalog(config, options);
    if (isUnread(catalog)) return complex(catalog);
    const facts = itemFacts(catalog, issue.labels, read.agentRouting);
    if (isUnread(facts)) return complex(facts);
    const verdict = await deriveType(
      {
        type: issue.type ?? null,
        ...(issue.size === undefined ? {} : { size: issue.size }),
        labels: issue.labels,
        title: issue.title,
        nativeType: issue.nativeType ?? null,
      },
      read.workTypes,
      () => (convention ??= conventionOf(read.policy, options)),
    );
    const base: RouteFacts = {
      agent: read.agentRouting.default,
      type: verdict.type,
      labels: issue.labels,
      catalog: facts,
      hitl: read.labels.hitl,
      knownSizes: read.sizes,
      batchSizes: read.labels.batchSizes,
      runtime: null,
    };
    const route = sized(base, read, issue);
    return { tier: deriveRoute(route.facts, route.rules).tier, why: null };
  };

  const batch = async (
    issues: readonly PickupTierIssue[],
  ): Promise<TierVerdict> => {
    const members: TierVerdict[] = [];
    for (const issue of issues) members.push(await tier(issue));
    return {
      tier: maxTier(["standard", ...members.map((m) => m.tier)]),
      why: members.find((m) => m.why !== null)?.why ?? null,
    };
  };

  return { tier, batch };
}

/** Derive one candidate issue's complexity tier (`tierReader`). */
export async function derivePickupTier(
  issue: PickupTierIssue,
  options: PickupTierOptions = {},
): Promise<Tier> {
  return (await tierReader(options).tier(issue)).tier;
}

/** Derive a `work_batch` pickup's complexity tier (`tierReader`). */
export async function deriveBatchTier(
  issues: readonly PickupTierIssue[],
  options: PickupTierOptions = {},
): Promise<Tier> {
  return (await tierReader(options).batch(issues)).tier;
}

/** The tier of a relaunch: the one its record carries. */
function recordedTier(
  action: Action,
  records: readonly ReadRecord[],
): TierVerdict {
  const tier = records.find((row) => row.record.id === action.relaunch?.record)
    ?.record.tier;
  return tier === undefined
    ? { tier: "complex", why: "the record it relaunches carries no tier" }
    : { tier, why: null };
}

/** The tier one planned pickup is admitted under. */
async function plannedTier(
  action: Action,
  byKey: ReadonlyMap<string, WantedItem>,
  reader: TierReader,
): Promise<TierVerdict> {
  const batch = batchItemsOf(action.evidence.batchItems);
  if (!batch.ok) return { tier: "complex", why: batch.failure.reason };
  if (batch.value === undefined || batch.value.length === 0) {
    const issue = byKey.get(action.target)?.queueIssue;
    return issue === undefined
      ? { tier: "complex", why: "the item was not read" }
      : reader.tier(issue);
  }
  const members = batch.value
    .map((member) => byKey.get(member.key)?.queueIssue)
    .filter((issue): issue is NonNullable<typeof issue> => Boolean(issue));
  return members.length === batch.value.length
    ? reader.batch(members)
    : { tier: "complex", why: "a batch member's item was not read" };
}

/** Annotate planned pickup actions (single, batch, and relaunch) with their complexity tier. */
export async function assignPickupTiers(
  actions: Action[],
  pickups: readonly WantedItem[],
  options: PickupTierOptions,
  records: readonly ReadRecord[] = [],
): Promise<void> {
  const byKey = new Map(pickups.map((item) => [item.key, item]));
  const reader = tierReader(options);
  for (const action of actions) {
    if (action.stage !== "pickup") continue;
    const { tier, why } =
      action.relaunch === undefined
        ? await plannedTier(action, byKey, reader)
        : recordedTier(action, records);
    action.tier = tier;
    if (why !== null) action.tierWhy = why;
  }
}
