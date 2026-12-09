/**
 * Derive a pickup candidate's complexity tier (`simple`, `standard`, or
 * `complex`) before account admission, using the same rules as `do-item`'s
 * `determine_route.ts`.
 *
 * A `work_batch` pickup starts at `standard` and elevates if any batch
 * member derives a higher tier (`complex`). When routing configuration or a
 * declared change-area catalog cannot be read, derivation fails closed to
 * `complex` so an unread rule never routes complex work onto a lower-tier
 * account.
 */
import { join, relative as relativePath, resolve } from "node:path";
import { swallow } from "../../shared/errors.ts";
import { Defect } from "../../shared/outcome.ts";
import { parseTrackerLabels } from "../../shared/tracker-labels.ts";
import { parseAgentRouting } from "../../skills/do-item/scripts/determine_agent.ts";
import {
  CatalogFieldError,
  type CatalogFacts,
  catalogFacts,
  deriveRoute,
  type RouteFacts,
} from "../../skills/do-item/scripts/determine_route.ts";
import {
  deriveType,
  type TitleConvention,
} from "../../skills/do-item/scripts/determine_type.ts";
import {
  parseRouting,
  TIERS,
  type Tier,
} from "../../skills/do-item/scripts/lib/routing.ts";
import {
  facetsOf,
  parseTrackerConfig,
} from "../../skills/do-item/scripts/lib/tracker/config.ts";
import {
  facetValueOf,
  type ResolvedFacet,
  usable,
} from "../../skills/do-item/scripts/lib/tracker/facets/config.ts";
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
   * `null` means the default-branch catalog could not be read and fails closed.
   */
  catalog?: ChangeAreaCatalog | null | undefined;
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

function resolveCatalog(
  config: Record<string, unknown>,
  options: PickupTierOptions,
): ChangeAreaCatalog | null | "none" {
  const configured = configuredCatalog(config);
  if (configured === null) return "none";
  const relative = repositoryPath(configured);
  if (!relative.ok) {
    swallow(
      new Error(relative.failure.reason),
      "configured change-area catalog path is invalid for pickup tier",
    );
    return null;
  }
  if (options.catalog !== undefined) return options.catalog;
  if (options.root === undefined) {
    swallow(
      new Error("no default-branch catalog or repository root was supplied"),
      "declared change-area catalog is unavailable for pickup tier",
    );
    return null;
  }
  const rootDir = resolve(options.root);
  const fullPath = resolve(join(rootDir, relative.value));
  const rel = relativePath(rootDir, fullPath);
  if (rel === "" || rel.startsWith("..") || /^[A-Za-z]:/.test(rel)) {
    swallow(
      new Error("change-area catalog path escapes the repository root"),
      "configured change-area catalog path is invalid for pickup tier",
    );
    return null;
  }
  try {
    return loadCatalogFile(fullPath);
  } catch (error) {
    if (isBug(error)) throw error;
    swallow(error, "change-area catalog could not be loaded for pickup tier");
    return null;
  }
}

function readCatalogFactsFor(
  config: Record<string, unknown>,
  options: PickupTierOptions,
  labels: string[],
  codeareaAreas: ReturnType<typeof parseAgentRouting>["codeareaAreas"],
): CatalogFacts | null {
  const catalog = resolveCatalog(config, options);
  if (catalog === "none") return { flags: [], reviews: [] };
  if (catalog === null) return null;
  try {
    return catalogFacts(catalog, labels, codeareaAreas);
  } catch (error) {
    if (!(error instanceof CatalogFieldError)) throw error;
    swallow(
      error,
      "change-area catalog facts could not be read for pickup tier",
    );
    return null;
  }
}

function sizesFor(
  issue: PickupTierIssue,
  sizeFacet: ResolvedFacet | null,
): string[] | undefined {
  if (sizeFacet !== null) {
    const sizeValue = facetValueOf(sizeFacet);
    if (issue.size === undefined)
      return issue.labels
        .map(sizeValue)
        .filter((label) => sizeFacet.values.includes(label));
    return issue.size === null ? [] : [issue.size];
  }
  if (issue.size !== undefined && issue.size !== null) return [issue.size];
  return undefined;
}

interface ParsedTierConfig {
  workTypes: ReturnType<typeof parseWorkTypes>;
  policy: ReturnType<typeof parsePrPolicy>;
  rules: ReturnType<typeof parseRouting>;
  agentRouting: ReturnType<typeof parseAgentRouting>;
  labels: ReturnType<typeof parseTrackerLabels>;
  sizeFacet: ResolvedFacet | null;
}

function readTierConfig(
  config: Record<string, unknown>,
  options: PickupTierOptions,
): ParsedTierConfig | null {
  try {
    const workTypes = parseWorkTypes(config);
    const policy = parsePrPolicy(config);
    const rules = parseRouting(config, workTypes);
    const agentRouting = parseAgentRouting(config);
    const labels = parseTrackerLabels(config);
    let sizeFacet: ResolvedFacet | null = null;
    if (options.root !== undefined) {
      const facets = facetsOf(parseTrackerConfig(config), options.root);
      sizeFacet = usable(facets.size) ? facets.size : null;
    }
    return { workTypes, policy, rules, agentRouting, labels, sizeFacet };
  } catch (error) {
    if (isBug(error)) throw error;
    swallow(
      error,
      "pickup complexity tier configuration could not be parsed; treating as complex",
    );
    return null;
  }
}

/**
 * Derive one candidate issue's complexity tier using `do-item`'s routing
 * rules. Fails closed to `complex` if routing settings cannot be read.
 */
export async function derivePickupTier(
  issue: PickupTierIssue,
  options: PickupTierOptions = {},
): Promise<Tier> {
  const config = options.values ?? {};
  const parsed = readTierConfig(config, options);
  if (parsed === null) return "complex";
  const titleConvention = async (): Promise<TitleConvention> => {
    if (options.root === undefined) {
      return {
        value: parsed.policy.titleFormat ?? "conventional",
        source:
          parsed.policy.titleFormat === null
            ? "default"
            : "pull_requests.title_format",
      };
    }
    const trunk =
      parsed.policy.titleFormat === null
        ? (options.defaultBranch ?? (await baseBranch(options.root)))
        : null;
    return detectTitleFormat(
      options.root,
      parsed.policy,
      trunk === null ? null : `origin/${trunk}`,
    );
  };
  const verdict = await deriveType(
    {
      type: issue.type ?? null,
      ...(issue.size === undefined ? {} : { size: issue.size }),
      labels: issue.labels,
      title: issue.title,
      nativeType: issue.nativeType ?? null,
    },
    parsed.workTypes,
    titleConvention,
  );
  const catalog = readCatalogFactsFor(
    config,
    options,
    issue.labels,
    parsed.agentRouting.codeareaAreas,
  );
  const sizes = sizesFor(issue, parsed.sizeFacet);
  const facts: RouteFacts = {
    agent: parsed.agentRouting.default,
    type: verdict.type,
    labels: issue.labels,
    catalog,
    hitl: parsed.labels.hitl,
    knownSizes: parsed.labels.batchSizes,
    batchSizes: parsed.labels.batchSizes,
    ...(sizes === undefined ? {} : { sizes }),
    runtime: null,
  };
  return deriveRoute(facts, parsed.rules).tier;
}

/**
 * Derive a `work_batch` pickup's complexity tier: `standard` by default,
 * elevated to `complex` if any member derives `complex`.
 */
export async function deriveBatchTier(
  issues: readonly PickupTierIssue[],
  options: PickupTierOptions = {},
): Promise<Tier> {
  const memberTiers = await Promise.all(
    issues.map((issue) => derivePickupTier(issue, options)),
  );
  return maxTier(["standard", ...memberTiers]);
}

/** Annotate planned pickup actions (single, batch, and relaunch) with their complexity tier. */
export async function assignPickupTiers(
  actions: Action[],
  pickups: readonly WantedItem[],
  options: PickupTierOptions,
  records: readonly ReadRecord[] = [],
): Promise<void> {
  const byKey = new Map(pickups.map((item) => [item.key, item]));
  for (const action of actions) {
    if (action.stage !== "pickup") continue;
    if (action.relaunch !== undefined) {
      const source = records.find(
        (row) => row.record.id === action.relaunch?.record,
      )?.record;
      action.tier = source?.tier ?? "complex";
      continue;
    }
    const batch = batchItemsOf(action.evidence.batchItems);
    if (!batch.ok) {
      swallow(
        batch.failure.cause ?? new Error(batch.failure.reason),
        "planned batch pickup evidence could not be parsed; treating as complex",
      );
      action.tier = "complex";
      continue;
    }
    if (batch.value !== undefined && batch.value.length > 0) {
      const memberIssues = batch.value
        .map((member) => byKey.get(member.key)?.queueIssue)
        .filter((issue): issue is NonNullable<typeof issue> => Boolean(issue));
      action.tier =
        memberIssues.length === batch.value.length
          ? await deriveBatchTier(memberIssues, options)
          : "complex";
      continue;
    }
    const issue = byKey.get(action.target)?.queueIssue;
    action.tier =
      issue === undefined ? "complex" : await derivePickupTier(issue, options);
  }
}
