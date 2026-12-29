/**
 * Small independent items sharing a configured change area use one pickup. The
 * group key is the priority lane the batch must stay within, the item's
 * in-flight compatibility bucket when footprints are read, and the area; the
 * group's lead is the first item that fits the point budget, and the siblings
 * after it are preferred by footprint affinity (`queue-batch-footprints.ts`).
 * A size that needs a person's verdict to stay in a batch never joins one here,
 * where nobody is there to give it: that item is its own pickup. Nor does an
 * urgent item, one with no priority, or a relaunch, which `work-batch` holds
 * back as a labelling gap: a batch holding one would stop on a question for a
 * person.
 */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { matchOne } from "../../shared/rule-matcher.ts";
import {
  parseWorkBatchSection,
  verdictSizes,
  type WorkBatchSettings,
} from "../../skills/work-batch/scripts/lib/policy.ts";
import { parseTrackerLabels } from "../../shared/tracker-labels.ts";
import { isRecord } from "../../shared/guards.ts";
import {
  areaOfLabel,
  parseAgentRouting,
} from "../../skills/do-item/scripts/determine_agent.ts";
import {
  parseTrackerConfig,
  facetsOf,
} from "../../skills/do-item/scripts/lib/tracker/config.ts";
import { facetValueOf } from "../../skills/do-item/scripts/lib/tracker/facets/config.ts";
import { UNKNOWN_FOOTPRINT } from "./overlap.ts";
import {
  type BatchFootprintContext,
  epicOf,
  inFlightBucket,
  mergeFootprints,
  siblingAffinity,
} from "./queue-batch-footprints.ts";
import type {
  Action,
  DispatchSection,
  MissingPriority,
  WantedItem,
} from "./types.ts";

/** Optional grouping constraints and footprint facts for `batchPickups`. */
export interface BatchOptions {
  /** Additional grouping key (such as priority lane); `null` keeps the item out of batches. */
  groupKey?: (key: string) => string | null;
  /** Overlap facts for in-flight isolation and sibling affinity. */
  footprints?: BatchFootprintContext;
}

export interface BatchItem {
  key: string;
  person: string;
  ancestor?: string;
  /** The epics the late hold check reads for the member (`WantedItem.ancestors`). */
  ancestors?: string[];
}

/**
 * A batch launch record's own fields: its members, and the default branch's
 * `dispatch.missing_priority` the tick read, which the pass hands its
 * proposal instead of reading its workspace's file. None for a single pickup.
 */
export function batchRecordFields(
  batch: BatchItem[] | undefined,
  section: Pick<DispatchSection, "missingPriority">,
): { batchItems?: BatchItem[]; missingPriority?: MissingPriority } {
  if (batch === undefined) return {};
  return {
    batchItems: batch,
    missingPriority: section.missingPriority ?? "hold",
  };
}

/** The actions that may join a batch: an item a continuation's scope names, or one with an untaken answer of its own, launches apart, so its session is handed the answer meant for it. */
function apart(actions: Action[], scoped?: ReadonlySet<string>): Action[] {
  return scoped === undefined
    ? actions
    : actions.filter((a) => !scoped.has(a.target));
}

const BUILTIN_SOLO_FLAGS = [
  "security",
  "has-migration",
  "breaking",
  "sensitive",
] as const;

interface EligibilityContext {
  routing: ReturnType<typeof parseAgentRouting>;
  policy: WorkBatchSettings;
  ownPickup: string[];
  options: BatchOptions | undefined;
}

function isBatchableIssue(
  item: WantedItem | undefined,
  policy: WorkBatchSettings,
  ownPickup: readonly string[],
): boolean {
  if (item?.servedPerson === undefined || item.batchAllowed === false)
    return false;
  const issue = item.queueIssue;
  if (issue === undefined) return false;
  const size = issue.size?.toLowerCase() ?? "";
  if (
    issue.priority <= 1 ||
    !Object.hasOwn(policy.sizePoints, size) ||
    ownPickup.includes(size)
  )
    return false;
  return !soloFlagged(issue, policy);
}

/** Whether a solo-flag label keeps the issue out of a batch: each starts its own review or human step. */
function soloFlagged(
  issue: NonNullable<WantedItem["queueIssue"]>,
  policy: WorkBatchSettings,
): boolean {
  return (
    matchOne(
      "work_batch.solo_flags",
      { labels: [...BUILTIN_SOLO_FLAGS, ...policy.soloFlags] },
      { labels: issue.labels },
    ) !== null
  );
}

/** The single configured change area an item's labels name, or `null` when they name none or several. */
function areaOf(
  item: WantedItem | undefined,
  routing: ReturnType<typeof parseAgentRouting>,
): string | null {
  const labels = item?.queueIssue?.labels ?? [];
  const areas = [
    ...new Set(labels.flatMap((l) => areaOfLabel(routing, l) ?? [])),
  ];
  return areas.length === 1 ? (areas[0] ?? null) : null;
}

function groupKeyOf(
  action: Action,
  item: WantedItem | undefined,
  ctx: EligibilityContext,
): string | null {
  if (action.stage !== "pickup" || action.relaunch !== undefined) return null;
  if (!isBatchableIssue(item, ctx.policy, ctx.ownPickup)) return null;
  const area = areaOf(item, ctx.routing);
  if (area === null) return null;
  const scope =
    ctx.options?.groupKey === undefined
      ? ""
      : ctx.options.groupKey(action.target);
  if (scope === null) return null;
  return `${scope}\0${bucketOf(action.target, ctx.options)}\0${area}`;
}

/**
 * The in-flight compatibility bucket, or an empty component when no footprint
 * facts were read: candidates then group by scope and area alone, so footprint
 * isolation is off for the whole tick. The tick always observes overlap facts,
 * so that is the defensive and test path, not a planned degradation.
 */
function bucketOf(key: string, options: BatchOptions | undefined): string {
  return options?.footprints === undefined
    ? ""
    : inFlightBucket(key, options.footprints);
}

/** Only launchable actions join: held, running and unreadable items never enter a batch. */
export function batchPickups(
  actions: Action[],
  wanted: WantedItem[],
  values: Record<string, unknown>,
  root: string,
  scoped?: ReadonlySet<string>,
  options?: BatchOptions,
): Action[] {
  const routing = parseAgentRouting(values);
  const sizeOf = facetValueOf(facetsOf(parseTrackerConfig(values), root).size);
  const labels = parseTrackerLabels(values);
  const policy = parseWorkBatchSection(
    values,
    labels.batchSizes.map(sizeOf),
    sizeOf,
  );
  const ctx: EligibilityContext = {
    routing,
    policy,
    ownPickup: verdictSizes(policy),
    options,
  };
  const byKey = new Map(wanted.map((i) => [i.key, i]));
  const groups = new Map<string, Action[]>();
  for (const action of apart(actions, scoped)) {
    const key = groupKeyOf(action, byKey.get(action.target), ctx);
    if (key === null) continue;
    const group = groups.get(key) ?? [];
    group.push(action);
    groups.set(key, group);
  }
  return groupedActions(groups, actions, wanted, policy, options?.footprints);
}

function groupedActions(
  groups: Map<string, Action[]>,
  actions: Action[],
  wanted: WantedItem[],
  policy: WorkBatchSettings,
  footprints?: BatchFootprintContext,
): Action[] {
  const removed = new Set<Action>();
  for (const group of groups.values()) {
    // The batch skill's normal upper bound; overflow stays a later independent launch.
    const members = fittingMembers(group, wanted, policy, footprints);
    if (members.length < 2) continue;
    const first = members[0];
    if (first === undefined) continue;
    const items: BatchItem[] = members.flatMap((a) => {
      const i = wanted.find((i) => i.key === a.target);
      return i?.servedPerson === undefined
        ? []
        : [
            {
              key: i.key,
              person: i.servedPerson,
              ...(i.ancestorEpic === undefined
                ? {}
                : { ancestor: i.ancestorEpic }),
              ...(i.ancestors === undefined ? {} : { ancestors: i.ancestors }),
            },
          ];
    });
    // Each member's own pickup, kept before the lead becomes the batch, so an enforced order can split it again.
    const parts = members.map((a) => ({ ...a, evidence: { ...a.evidence } }));
    first.evidence.batchItems = JSON.stringify(items);
    first.batchParts = parts;
    first.reason += `; one work-batch pickup for ${items.map((i) => i.key).join(", ")}`;
    for (const action of members.slice(1)) removed.add(action);
  }
  return actions.filter((a) => !removed.has(a));
}

/** Whether a value is a list of item keys, such as an ancestor chain. */
function isKeyList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** An ancestor chain carried as JSON evidence; `undefined` when absent. */
export function ancestorsOf(
  value: unknown,
): Outcome<string[] | undefined, "invalid"> {
  if (value === undefined) return ok(undefined);
  if (typeof value !== "string")
    return failed("invalid", "ancestor evidence is not text");
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    return failed("invalid", "ancestor evidence is not JSON", error);
  }
  return isKeyList(parsed)
    ? ok(parsed)
    : failed("invalid", "ancestor evidence is not a list of keys");
}

/** Evidence is parsed as data before it reaches a launch or shell command. */
export function batchItemsOf(
  value: unknown,
): Outcome<BatchItem[] | undefined, "invalid"> {
  if (value === undefined) return ok(undefined);
  if (typeof value !== "string")
    return failed("invalid", "batch evidence is not text");
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    return failed("invalid", "batch evidence is not JSON", error);
  }
  if (!Array.isArray(parsed))
    return failed("invalid", "batch evidence is not a list");
  const items: BatchItem[] = [];
  for (const i of parsed) {
    if (
      !isRecord(i) ||
      typeof i.key !== "string" ||
      typeof i.person !== "string" ||
      (i.ancestor !== undefined && typeof i.ancestor !== "string") ||
      (i.ancestors !== undefined && !isKeyList(i.ancestors))
    )
      return failed("invalid", "batch member is malformed");
    items.push({
      key: i.key,
      person: i.person,
      ...(typeof i.ancestor === "string" ? { ancestor: i.ancestor } : {}),
      ...(isKeyList(i.ancestors) ? { ancestors: i.ancestors } : {}),
    });
  }
  return ok(items);
}

function bestFittingIndex(
  pool: readonly Action[],
  remaining: number,
  costOf: (action: Action) => number | undefined,
  scoreOf: (action: Action) => number,
): number {
  let bestAt = -1;
  let bestScore = -1;
  for (let i = 0; i < pool.length; i++) {
    const candidate = pool[i];
    if (candidate === undefined) continue;
    const cost = costOf(candidate);
    if (cost === undefined || cost > remaining) continue;
    const score = scoreOf(candidate);
    if (score > bestScore) {
      bestScore = score;
      bestAt = i;
    }
  }
  return bestAt;
}

function fittingMembers(
  group: Action[],
  wanted: WantedItem[],
  policy: WorkBatchSettings,
  footprints?: BatchFootprintContext,
): Action[] {
  if (policy.maxItems < 1) return [];
  const byKey = new Map(wanted.map((i) => [i.key, i]));
  const costOf = (action: Action) =>
    policy.sizePoints[
      byKey.get(action.target)?.queueIssue?.size?.toLowerCase() ?? ""
    ];
  const fpOf = (key: string) =>
    footprints?.footprints.get(key) ?? UNKNOWN_FOOTPRINT;
  const lead = leadOf(group, policy.pointBudget, costOf);
  if (lead === null) return [];
  let points = lead.cost;
  const members: Action[] = [lead.action];
  let batchFp = fpOf(lead.action.target);
  const leadEpic = epicOf(byKey.get(lead.action.target));
  const pool = group.slice(lead.index + 1);
  while (members.length < policy.maxItems && pool.length > 0) {
    const affinity = (candidate: Action): number =>
      siblingAffinity(
        batchFp,
        leadEpic,
        fpOf(candidate.target),
        epicOf(byKey.get(candidate.target)),
        footprints?.model,
      );
    const bestAt = bestFittingIndex(
      pool,
      policy.pointBudget - points,
      costOf,
      affinity,
    );
    const chosen = bestAt < 0 ? undefined : pool.splice(bestAt, 1)[0];
    if (chosen === undefined) break;
    points += costOf(chosen) ?? 0;
    members.push(chosen);
    batchFp = mergeFootprints(batchFp, fpOf(chosen.target));
  }
  return members;
}

/** The group's first item that fits the point budget, with its place and cost; `null` when none fits. */
function leadOf(
  group: readonly Action[],
  pointBudget: number,
  costOf: (action: Action) => number | undefined,
): { index: number; action: Action; cost: number } | null {
  const index = group.findIndex((action) => {
    const cost = costOf(action);
    return cost !== undefined && cost <= pointBudget;
  });
  const action = index < 0 ? undefined : group[index];
  const cost = action === undefined ? undefined : costOf(action);
  return action === undefined || cost === undefined
    ? null
    : { index, action, cost };
}
