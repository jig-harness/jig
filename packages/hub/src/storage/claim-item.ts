// Scope: what a claimed item said of itself and of its parent, read in the
// decision that grants the attempt. A field that nobody stated, or that cannot
// be read, is left out: unknown is never written as none. Nothing here throws
// over a damaged row, because that would refuse the claim.
import { dropped } from "../../../../plugin/shared/dropped.ts";
import { isIssueDependencyRef } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  labelledValue,
  type ListedField,
  type ListedValues,
  listedValue,
} from "../core/listed-values.ts";
import { byCodeUnit } from "../core/source-bindings/checkpoint.ts";
import { first, isIdentifier, type Queries } from "./connection.ts";
import { type Fields, fields, whole } from "./measurement/model.ts";
import { parseStoredJson } from "./records.ts";
import {
  ISSUE_TYPE_FACET,
  ISSUE_TYPE_NONE_FACET,
  ISSUE_TYPE_UNREAD_FACET,
  issueItem,
  PRIORITY_GAP_FACET,
} from "./source-facts.ts";
import { LISTED_PRIORITY, type SourceItemRef } from "./source-model.ts";
import { sourceItemOf, workIdOf } from "./work-id.ts";

/** Whether an issue counts as an epic under the label roles of a repository.
 * Undefined when those roles, or what they ask about, are not known. The native
 * type is null when the issue has none, and undefined when nobody read it. */
export type EpicTest = (
  repositoryId: string,
  issue: {
    readonly labels: readonly string[];
    readonly nativeType: string | null | undefined;
  },
) => boolean | undefined;

/** What a claim asks about a repository. Each answer is undefined while the
 * configuration on its managed base is not known. */
export interface ClaimRules {
  readonly isEpic: EpicTest;
  readonly listedValues: (repositoryId: string) => ListedValues | undefined;
}

/** The parent of an item. Each field is left out while it is not known. */
interface ParentAtClaim {
  /** The parent as work, by its stable IDs. */
  readonly id: string;
  /** Its repository, where that is another one than the item's. */
  readonly repository?: string;
  /** Whether it counted as an epic. */
  readonly epic?: boolean;
}

/** A stored item as far as it can be read. */
interface StoredItem {
  readonly repo: string | null;
  readonly priority: bigint | null;
  readonly parentId: string | null;
  readonly presence: Fields | undefined;
  readonly families: Fields | undefined;
  readonly facets: ReadonlyMap<string, readonly string[]>;
}

function storedItem(
  tx: Queries,
  { partition, item }: SourceItemRef,
): StoredItem | undefined {
  const row = first<{
    repo: string | null;
    priority: bigint | null;
    parent_id: string | null;
    presence: string;
    family_revision: string;
    facets: string;
  }>(
    tx,
    sql`SELECT i.repo,i.priority,i.parent_id,i.presence,i.family_revision,
      (SELECT COALESCE(json_group_array(json_array(facet,value_text)),'[]') FROM item_facet AS f
        WHERE f.p=i.p AND f.item=i.item AND f.facet IN
          (${ISSUE_TYPE_FACET},${ISSUE_TYPE_NONE_FACET},${ISSUE_TYPE_UNREAD_FACET},${PRIORITY_GAP_FACET},'issue-parent','issue-label','pull-label')) AS facets
      FROM source_item AS i WHERE i.p=${partition} AND i.item=${item}`,
  );
  if (!row) return undefined;
  const pairs = parseStoredJson(row.facets);
  const facets = new Map<string, string[]>();
  for (const [facet, value] of (Array.isArray(pairs) ? pairs : []) as [
    string,
    string,
  ][])
    facets.set(facet, [...(facets.get(facet) ?? []), value]);
  for (const values of facets.values()) values.sort(byCodeUnit);
  return {
    repo: row.repo,
    priority: row.priority,
    parentId: row.parent_id,
    // Read here and not in SQL, where a damaged text would refuse the claim.
    presence: fields(parseStoredJson(row.presence)),
    families: fields(parseStoredJson(row.family_revision)),
    facets,
  };
}

/** That an item stated a value which is not kept as text: `false` when the
 * repository's configuration does not list it, null when that configuration was
 * not known, and `true` for listed ones beyond the first eight. */
interface Withheld {
  readonly listed: boolean | null;
}

/** What may be kept of values that somebody wrote: the listed ones, in the
 * configuration's spelling, and once that there were others. */
function keptValues(
  field: ListedField,
  values: readonly string[],
  listed: ListedValues | undefined,
): readonly (string | Withheld)[] {
  if (!values.length) return [];
  if (!listed) return [{ listed: null }];
  const known = values.map((value) => listedValue(listed, field, value));
  const kept = new Set(known.filter((value) => value !== undefined));
  return [
    ...[...kept].sort(byCodeUnit).slice(0, MAX_AREAS),
    ...(kept.size > MAX_AREAS ? [{ listed: true } as const] : []),
    ...(known.includes(undefined) ? [{ listed: false } as const] : []),
  ];
}
const MAX_AREAS = 8;

/** The values that an item's labels state, by field. No other label is looked
 * at. Undefined when nobody read the labels. */
function labelledValues({ facets, presence }: StoredItem) {
  const labels = [
    ...(facets.get("issue-label") ?? []),
    ...(facets.get("pull-label") ?? []),
  ];
  const wasRead = [presence?.issueLabels, presence?.pullLabels].some(
    (state) => state === "value" || state === "empty",
  );
  if (!wasRead && !labels.length) return undefined;
  const found = Map.groupBy(
    labels.flatMap((label) => labelledValue(label) ?? []),
    ({ field }) => field,
  );
  return (field: ListedField) =>
    (found.get(field) ?? []).map(({ value }) => value);
}

/** What an item says of itself, by the labels and the fields of its source. */
function valuesOf(
  stored: StoredItem,
  listed: ListedValues | undefined,
  isPull: boolean,
) {
  const labelled = labelledValues(stored);
  const kept = (field: ListedField) =>
    labelled && keptValues(field, labelled(field), listed);
  /** One value, null when the labels were read and state none. */
  const one = (field: ListedField) => {
    const values = kept(field);
    return values && (values[0] ?? null);
  };
  // A pull request has no native type and no priority field.
  const native = isPull ? null : nativeTypeOf(stored);
  const typeLabel = one("type");
  return {
    // The tracker's own type decides. One that nobody read may still be there,
    // and no label stands in for one that a read could not see.
    type: native
      ? keptValues("type", [native], listed)[0]
      : native === null
        ? typeLabel
        : stored.facets.has(ISSUE_TYPE_UNREAD_FACET)
          ? undefined
          : (typeLabel ?? undefined),
    size: one("size"),
    areas: kept("area"),
    priority: isPull
      ? one("priority")
      : priorityOf(stored, listed, one("priority")),
  };
}

/** A rank on the scale of the trackers is kept without a listing, since a number
 * can't hold what somebody wrote. Anything else counts as not listed. */
function keptRank(stored: unknown): number | Withheld {
  const rank = typeof stored === "bigint" ? Number(stored) : whole(stored);
  return rank !== null && rank >= 0 && rank <= 4 ? rank : { listed: false };
}

/** The name that the priority field holds in place of a rank. The configuration
 * must still list one that it listed when the item was read. */
function keptName(gap: string, listed: ListedValues | undefined) {
  if (!listed || gap === "unchecked") return { listed: null };
  const name = gap.startsWith(LISTED_PRIORITY)
    ? listedValue(listed, "priority", gap.slice(LISTED_PRIORITY.length))
    : undefined;
  return name ?? { listed: false };
}

/** The priority field decides, also where it was read and holds none, and no
 * label stands in for one that could not be read. A label speaks only for an
 * item whose repository or source states no priority in a field. */
function priorityOf(
  { priority, presence, facets }: StoredItem,
  listed: ListedValues | undefined,
  label: string | Withheld | null | undefined,
): number | string | Withheld | null | undefined {
  const gap = facets.get(PRIORITY_GAP_FACET)?.[0];
  // A rank that an earlier read left says nothing of the field now.
  if (gap === "unread") return undefined;
  if (priority !== null) return keptRank(priority);
  if (gap === "no-field") return presence && label;
  if (gap !== undefined) return keptName(gap, listed);
  const wasRead = ["null", "empty"].includes(String(presence?.priority));
  if (wasRead) return null;
  return presence && (label ?? undefined);
}

/** The parent that a qualified reference names, when it can be read. */
function referenced(parent: unknown): SourceItemRef | undefined {
  return isIssueDependencyRef(parent) &&
    [parent.namespace, parent.issueId].every(isIdentifier)
    ? {
        partition: `tracker:${parent.trackerInstanceId}`,
        item: issueItem(parent.namespace, parent.issueId),
      }
    : undefined;
}

/** The parent in the item's own namespace, or null when none was read. */
function localParent(
  { partition, item }: SourceItemRef,
  { parentId, presence }: StoredItem,
): SourceItemRef | null | undefined {
  if (parentId === null)
    return presence?.parentIssueId === "null" ? null : undefined;
  const key = parseStoredJson(item);
  const namespace: unknown = Array.isArray(key) ? key[0] : undefined;
  return typeof namespace === "string" || namespace === null
    ? { partition, item: issueItem(namespace, parentId) }
    : undefined;
}

/** Null when the item was read and has no parent, undefined when that is not
 * known. A parent of another tracker or namespace stands in a facet of the
 * revision that decided it; an older one counts no more. */
function parentRef(
  ref: SourceItemRef,
  stored: StoredItem,
): SourceItemRef | null | undefined {
  const [qualified] = stored.facets.get("issue-parent") ?? [];
  if (qualified === undefined) return localParent(ref, stored);
  const revision = fields(stored.families?.parentIssueId)?.revision;
  if (revision === undefined) return undefined;
  const prefix = `${revision}:`;
  return qualified.startsWith(prefix)
    ? referenced(parseStoredJson(qualified.slice(prefix.length)))
    : localParent(ref, stored);
}

/** The native type of a stored item: null when a read said that it has none,
 * undefined when no read said anything of it. */
function nativeTypeOf({ facets }: StoredItem) {
  const [type] = facets.get(ISSUE_TYPE_FACET) ?? [];
  return type ?? (facets.has(ISSUE_TYPE_NONE_FACET) ? null : undefined);
}

/** What a rule of the running Hub answers. One that fails answers nothing. */
function answered<T>(ask: () => T): T | undefined {
  try {
    return ask();
  } catch (error) {
    dropped(error, "a claim goes on without what a rule can't say");
    return undefined;
  }
}

/** Whether the parent counts as an epic. Labels or a type that nobody read can
 * still make it one, but never prove that it is none. */
function countsAsEpic(
  parent: StoredItem,
  repository: string | null,
  isEpic: EpicTest | undefined,
): boolean | undefined {
  if (!repository || !isEpic) return undefined;
  const epic = answered(() =>
    isEpic(repository, {
      labels: parent.facets.get("issue-label") ?? [],
      nativeType: nativeTypeOf(parent),
    }),
  );
  const labels = parent.presence?.issueLabels;
  return epic || labels === "value" || labels === "empty" ? epic : undefined;
}

function parentAtClaim(
  tx: Queries,
  ref: SourceItemRef,
  stored: StoredItem,
  isEpic: EpicTest | undefined,
): ParentAtClaim | null | undefined {
  if (!ref.partition.startsWith("tracker:")) return undefined;
  const parent = parentRef(ref, stored);
  if (!parent) return parent;
  const id = workIdOf(parent);
  if (id === undefined) return undefined;
  const named = { id };
  const found = storedItem(tx, parent);
  if (!found) return named;
  const { repo } = stored;
  // Its own repository says what an epic is, and nobody else.
  const repository = found.repo;
  const epic = countsAsEpic(found, repository, isEpic);
  return {
    ...named,
    ...(repository && repository !== repo ? { repository } : {}),
    ...(epic === undefined ? {} : { epic }),
  };
}

/** What the claimed item said of itself, as fields of the kept row: its type,
 * size, areas, priority and parent. Null, or an empty list of areas, says that
 * it was read and has none; a field that is missing is not known. No text that
 * the repository's configuration doesn't list gets in. */
export function itemAtClaim(
  tx: Queries,
  workId: string,
  rules: ClaimRules | undefined,
): {
  readonly facts: Readonly<Record<string, unknown>>;
  readonly repositories: readonly string[];
} {
  const ref = sourceItemOf(workId);
  const stored = ref && storedItem(tx, ref);
  if (!stored) return { facts: {}, repositories: [] };
  const { repo } = stored;
  const listed = repo ? answered(() => rules?.listedValues(repo)) : undefined;
  const facts = {
    ...valuesOf(stored, listed, !ref.partition.startsWith("tracker:")),
    parent: parentAtClaim(tx, ref, stored, rules?.isEpic),
  };
  return {
    facts: Object.fromEntries(
      Object.entries(facts).filter(([, value]) => value !== undefined),
    ),
    repositories: repo ? [repo] : [],
  };
}
