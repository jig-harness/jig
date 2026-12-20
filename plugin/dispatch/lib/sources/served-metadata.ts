/** The walk's native facts are shared; interpreted child facets stay local to the repository. */
import { cacheByVersion } from "../../../shared/outbound/cache.ts";
import type {
  Assigner,
  IssueRelation,
  PoolIssue,
  QueueRelation,
  Tracker,
} from "../../../skills/do-item/scripts/lib/tracker/port.ts";
import { trackerStateMaps } from "../../../skills/do-item/scripts/lib/tracker/port.ts";
import { keptAssignedBy } from "./assigner-reads.ts";
import type { PickupReads } from "../pickup-reads.ts";
import { trackerScope, type ServedView } from "./served-reads.ts";
import { closed } from "./served-pull.ts";

export interface Metadata {
  updatedAt: string;
  by: Assigner | null;
  /** Why no user made the assignment, as the history read in full answered: kept like the rest until the item changes. */
  noAssigner?: string;
  relations: IssueRelation[];
  children: PoolIssue[];
  description: string | null;
}
/**
 * Who made the assignment, or the history's definite answer that no user
 * did; a failed read throws. Kept apart from the rest by the item's update
 * time alone (`assigner-reads.ts`), so a full reading asks only whether
 * each assigner can still write.
 */
export async function assigner(
  tracker: Tracker,
  issue: PoolIssue,
  identity: string | null,
  cache: PickupReads,
  view: ServedView,
): Promise<Pick<Metadata, "by" | "noAssigner">> {
  if (identity === null || issue.assignee === null) return { by: null };
  const read = await view.once(
    `assignment ${issue.identifier} ${identity} ${issue.updatedAt ?? ""}`,
    (bound) => keptAssignedBy(tracker, issue, identity, cache, bound?.signal),
  );
  return read.ok
    ? { by: read.value }
    : { by: null, noAssigner: read.failure.reason };
}

/** Child native rows are read once; each repository interprets them itself. */
async function childrenOf(
  tracker: Tracker,
  issue: PoolIssue,
  view: ServedView,
  assigned: Pick<Metadata, "by" | "noAssigner">,
): Promise<PoolIssue[]> {
  if (assigned.noAssigner !== undefined || !issue.hasOpenChildren) return [];
  const source = tracker.dispatchSource;
  if (source === undefined)
    return view.once(`children ${issue.identifier}`, () =>
      tracker.openChildren(issue.identifier),
    );
  const rows = await view.once(`native children ${issue.identifier}`, (bound) =>
    source.children(issue.identifier, bound),
  );
  return (
    await Promise.all(rows.map((raw) => source.project(raw, view.bound)))
  ).filter((child) => !closed(child));
}

/** Relations already carried by a queue supersede the kept metadata. */
const relationsOf = (carried: QueueRelation[]) =>
  carried.map(({ type, issue }) => ({ type, issue }));

async function issueRelations(
  tracker: Tracker,
  issue: PoolIssue,
  view: ServedView,
): Promise<IssueRelation[]> {
  const source = tracker.dispatchSource;
  if (source?.projectRelations !== undefined && view.raw !== undefined) {
    const row = await view.raw(issue.identifier);
    const carried =
      row === null ? null : await source.projectRelations(row, view.bound);
    if (carried !== null) return carried;
  }
  return view.once(
    `relations ${issue.identifier} ${tracker.readinessKey ?? ""}`,
    () => tracker.listRelations(issue.identifier),
  );
}

/** Membership has a separate version: a moved child need not update its former parent. */
async function membership(
  tracker: Tracker,
  issue: PoolIssue,
  view: ServedView,
  assigned: Pick<Metadata, "by" | "noAssigner">,
): Promise<Pick<Metadata, "children" | "description">> {
  const children = await childrenOf(tracker, issue, view, assigned);
  const description =
    children.length > 0 ? await descriptionOf(tracker, issue, view) : "";
  return { children, description };
}

/** An epic's description: from its native row where the row carries it, else read on its own; `null` when it cannot be read. */
async function descriptionOf(
  tracker: Tracker,
  issue: PoolIssue,
  view: ServedView,
): Promise<string | null> {
  const describe = tracker.dispatchSource?.describe;
  if (describe !== undefined && view.raw !== undefined) {
    const row = await view.raw(issue.identifier);
    const carried = row === null ? null : describe(row);
    if (carried !== null) return carried.description;
  }
  return view.once(
    `description ${issue.identifier}`,
    async () => (await tracker.getIssue(issue.identifier))?.description ?? null,
  );
}

async function metadataKey(
  tracker: Tracker,
  issue: PoolIssue,
  identity: string | null,
  acceptanceOnly: boolean,
): Promise<string> {
  const credential = (await tracker.dispatchSource?.credential()) ?? "";
  const interpretation = JSON.stringify([
    tracker.configKey ?? "",
    tracker.readinessKey ?? "",
    trackerStateMaps(tracker),
  ]);
  const scope = identity === null ? "plan" : "item";
  return `${trackerScope(tracker)}:${credential}:${interpretation}:${scope}:${issue.identifier}:${identity}:${issue.hasOpenChildren ? "open-children" : ""}${acceptanceOnly ? ":acceptance" : ""}`;
}

/** Cache entries without a timestamp are never reused. */
export async function metadata(
  tracker: Tracker,
  issue: PoolIssue,
  identity: string | null,
  cache: PickupReads,
  carried: QueueRelation[] | null,
  view: ServedView,
  acceptanceOnly = false,
): Promise<Metadata> {
  const key = await metadataKey(tracker, issue, identity, acceptanceOnly);
  // An epic's remaining children decide its acceptance, whoever assigned it.
  const childrenFor = (assigned: Pick<Metadata, "by" | "noAssigner">) =>
    membership(
      tracker,
      issue,
      view,
      acceptanceOnly ? { by: assigned.by } : assigned,
    );
  const nativeGitHub =
    tracker.adapter === "github" && tracker.dispatchSource !== undefined;
  const kept = await cacheByVersion<Metadata>(
    cache,
    `versioned:${key}`,
    // GitHub does not timestamp every relation or membership edit. Changed
    // keys and scheduled full readings also invalidate these facts.
    issue.updatedAt && nativeGitHub
      ? `${issue.updatedAt}:${view.metadataEpoch?.(issue.identifier) ?? view.readAt}`
      : issue.updatedAt,
    async () => {
      const assigned = await assigner(tracker, issue, identity, cache, view);
      // An item no user assigned is not placed, so its relations are not read.
      const relations =
        carried !== null
          ? relationsOf(carried)
          : assigned.noAssigner === undefined
            ? await issueRelations(tracker, issue, view)
            : [];
      const value = {
        updatedAt: issue.updatedAt ?? "",
        ...assigned,
        relations,
        ...(nativeGitHub || identity === null
          ? { children: [], description: "" }
          : await childrenFor(assigned)),
      };
      return value;
    },
    (value) => value.description !== null,
  );
  const value =
    nativeGitHub && identity !== null
      ? {
          ...kept,
          ...(await cacheByVersion(
            cache,
            `membership:${key}`,
            issue.updatedAt
              ? `${issue.updatedAt}:${view.membershipEpoch?.() ?? view.readAt}`
              : undefined,
            () => childrenFor(kept),
            (value) => value.description !== null,
          )),
        }
      : kept;
  return carried === null
    ? value
    : { ...value, relations: relationsOf(carried) };
}

/** What the walk needs to know of a node it places. */
export const nodeMetadata = (
  walk: {
    tracker: Tracker;
    identity: string;
    cache: PickupReads;
    view: ServedView;
  },
  node: { issue: PoolIssue; acceptanceOnly?: true | undefined },
  carried: QueueRelation[] | null,
): Promise<Metadata> =>
  metadata(
    walk.tracker,
    node.issue,
    walk.identity,
    walk.cache,
    carried,
    walk.view,
    node.acceptanceOnly,
  );
