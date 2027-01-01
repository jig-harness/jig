// Scope: reads of the projected source items, their facets and their links.
import { decoded, itemFacts, sourceKey } from "./item-facts.ts";
import { isIssueDependencyRef } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  identifier,
  type Queries,
  readQuery,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import { parseStoredJson } from "./records.ts";
import {
  APPROVAL_FAMILY,
  EPIC_CHILD_FACET,
  EPIC_COMPLETE_FACET,
  EPIC_RETRY_FACET,
  EPIC_SUMMARY_FACET,
  FACT_COLUMNS,
  type FactColumn,
  HISTORY_FAMILY,
  ISSUE_TYPE_FACET,
  ISSUE_TYPE_UNREAD_FACET,
  type ItemFacet,
} from "./source-facts.ts";
import { itemLinks } from "./source-links.ts";
import type {
  ApprovalUse,
  BoundItems,
  BoundItemsQuery,
  LiveApproval,
  SourceCoverage,
  SourceItemApproval,
  SourceItemRef,
  SourceItemView,
  SourceLink,
} from "./source-model.ts";
import { checkSourcePartition, observationEntity } from "./source.ts";
import { decodeRow, type ItemRow, type StoredRow } from "./source-row.ts";

const MAX_PAGE = 500;

/** How many reads one step through the keys looks at, so that a long history
 * holds the Hub only for a few milliseconds at a time. */
const KEYS_PER_STEP = 1_000;

/** A saved place in `observation` write order, with that row's identity. */
export type KeyMark = { readonly rowid: number; readonly mark: string };
type AddedPlace = { readonly after: KeyMark; readonly until?: number };
export type KeyPlace =
  | { readonly eventId: string; readonly revision: number }
  | AddedPlace;

const TRUSTED = observationEntity("trusted", "");
const TRUSTED_END = TRUSTED.replace(/:$/, ";");
type MarkRow = { rowid: bigint; mark: string };
const toMark = (r?: MarkRow): KeyMark =>
  r
    ? { rowid: storedInteger(r.rowid, "observation.rowid", 1), mark: r.mark }
    : { rowid: 0, mark: "" };
const TOP_OBSERVATION = sql`SELECT rowid,json_array(rowid,p,source,event_id,revision) AS mark FROM observation NOT INDEXED ORDER BY rowid DESC NULLS FIRST LIMIT 1`;
const topMark = (db: Queries) => toMark(first<MarkRow>(db, TOP_OBSERVATION));

function addedKeys(db: Queries, p: string, { after, until }: AddedPlace) {
  const rows = db.all<MarkRow & { item: string; key: string | null }>(sql`
    SELECT o.rowid,json_array(o.rowid,o.p,o.source,o.event_id,o.revision) AS mark,o.binding AS item,
      CASE WHEN o.p=${p} AND o.source='tracker' AND o.event_id>=${TRUSTED} AND o.event_id<${TRUSTED_END}
        AND json_valid(o.details) THEN json_extract(o.details,'$.observation.issueKey') END AS key
    FROM observation AS o NOT INDEXED
    WHERE o.rowid>=${after.rowid || 1} ${until == null ? sql`` : sql`AND o.rowid<=${Math.max(after.rowid, until)}`}
    ORDER BY o.rowid NULLS LAST LIMIT ${KEYS_PER_STEP + Number(after.rowid > 0)}`);
  if (after.rowid > 0 && rows[0]?.mark !== after.mark)
    return { keys: [], reset: true as const };
  const added = after.rowid > 0 ? rows.slice(1) : rows;
  const mark = added.length ? toMark(added.at(-1)) : after;
  const more = added.length === KEYS_PER_STEP;
  const end = until ?? (more ? topMark(db).rowid : 0);
  return {
    keys: added.flatMap(({ item, key }) => (key ? [{ item, key }] : [])),
    mark,
    ...(more && mark.rowid < end && { next: { after: mark, until: end } }),
  };
}

/** A bounded, caller-supplied page size. */
export function pageLimit(limit: number): number {
  const size = safeInteger(limit, "page limit", 1);
  if (size > MAX_PAGE)
    throw new HubStorageError("invalid-input", "page limit is too large");
  return size;
}

function text(row: ItemRow, column: FactColumn): string | null {
  const value = row.columns[column];
  if (value === null || typeof value === "string") return value;
  throw new HubStorageError(
    "invalid-database",
    `invalid stored Hub item ${column}`,
  );
}

function whole(row: ItemRow, column: FactColumn): number | null {
  const value = row.columns[column];
  if (value === null || typeof value === "number") return value;
  throw new HubStorageError(
    "invalid-database",
    `invalid stored Hub item ${column}`,
  );
}

/** A complete history reaches only to the revision that carried it: once the
 * item moved on, later events are a known gap. */
function historyCoverage(row: ItemRow): SourceCoverage {
  const [family, current] =
    row.kind === "issue"
      ? [HISTORY_FAMILY, "state"]
      : [APPROVAL_FAMILY, "comparison"];
  const history = row.families[family];
  const latest = row.families[current];
  if (!history) return "unknown";
  const reaches =
    history.revision === latest?.revision && history.trust === latest.trust;
  return history.coverage === "complete" && !reaches
    ? "partial"
    : history.coverage;
}

function approvalOf(row: ItemRow): SourceItemApproval | null {
  const decision = text(row, "forge_decision");
  const baseRef = text(row, "approval_base_ref");
  const sourceRevision = whole(row, "approval_rev");
  const observedAtMs = whole(row, "approval_observed_ms");
  const coverage = row.families[APPROVAL_FAMILY]?.coverage;
  if (
    decision === null ||
    baseRef === null ||
    sourceRevision === null ||
    observedAtMs === null ||
    coverage === undefined
  )
    return null;
  return {
    decision,
    baseRef,
    coverage,
    sourceRevision,
    observedAtMs,
    expiresAtMs: whole(row, "approval_expires"),
  };
}

/** The observation fields `presence` covers, by kind of item. */
const FIELDS = {
  issue: [
    "state",
    "workflowState",
    "closedAtMs",
    "issueKey",
    "title",
    "priority",
    "epicId",
    "parentIssueId",
    "assignee",
    "assigneeId",
    "assignees",
    "issueLabels",
    "blockedBy",
    "deliveryHistory",
  ],
  pull: [
    "headSha",
    "baseSha",
    "state",
    "landed",
    "mergeableState",
    "unresolvedThreadCount",
    "title",
    "author",
    "assignees",
    "isDraft",
    "commentCount",
    "additions",
    "deletions",
    "changedFiles",
    "pullLabels",
    "requestedReviewers",
    "approvalEvidence",
    "checks",
  ],
} as const;

/** An older Hub can update the local parent without changing the facet. */
function parentRefOf(row: ItemRow, value: string | undefined) {
  const prefix = `${row.families.parentIssueId?.revision}:`;
  if (!value?.startsWith(prefix)) return {};
  const parent = parseStoredJson(value.slice(prefix.length));
  if (!isIssueDependencyRef(parent))
    throw new HubStorageError(
      "invalid-database",
      "invalid stored issue parent",
    );
  return { parentIssueRef: parent };
}

export function viewOf(
  row: ItemRow,
  facets: ReadonlyMap<string, readonly string[]>,
): SourceItemView {
  const draft = whole(row, "draft");
  const facet = (name: ItemFacet) => facets.get(name) ?? [];
  return {
    partition: row.partition,
    item: row.item,
    kind: row.kind,
    repositoryId: text(row, "repo"),
    evidenceRevision: row.evidenceRevision,
    verification: row.unverified ? "stale-unverified" : "current",
    historyCoverage: historyCoverage(row),
    families: row.families,
    presence: Object.fromEntries(
      FIELDS[row.kind].map((field) => [field, row.presence[field] ?? "absent"]),
    ),
    state: text(row, "source_state"),
    workflow: text(row, "workflow"),
    issueKey: text(row, "issue_key"),
    prNumber: row.prNumber,
    title: text(row, "title"),
    closedAtMs: whole(row, "closed_ms"),
    priority: whole(row, "priority"),
    epicId: text(row, "epic_id"),
    ...issueTypeOf(facets),
    ...epicWorkOf(facets),
    parentId: text(row, "parent_id"),
    ...parentRefOf(row, facet("issue-parent")[0]),
    assignee: text(row, "assignee"),
    assigneeId: text(row, "assignee_id"),
    assignees: facet("assignee"),
    author: text(row, "author"),
    isDraft: draft === null ? null : draft === 1,
    commentCount: whole(row, "comments"),
    unresolvedThreadCount: whole(row, "unresolved"),
    mergeableState: text(row, "mergeable_state"),
    ciStatus: text(row, "ci_status"),
    additions: whole(row, "additions"),
    deletions: whole(row, "deletions"),
    changedFiles: whole(row, "changed_files"),
    headSha: text(row, "head_sha"),
    baseSha: text(row, "base_sha"),
    readinessExpiresAtMs: whole(row, "readiness_expires"),
    approval: approvalOf(row),
    labels: facet(row.kind === "issue" ? "issue-label" : "pull-label"),
    requestedReviewers: facet("requested-reviewer"),
  };
}

function issueTypeOf(facets: ReadonlyMap<string, readonly string[]>) {
  const issueType = facets.get(ISSUE_TYPE_FACET)?.[0];
  return {
    ...(issueType === undefined ? {} : { issueType }),
    ...(facets.has(ISSUE_TYPE_UNREAD_FACET)
      ? { issueTypeUnread: true as const }
      : {}),
  };
}

function epicWorkOf(facets: ReadonlyMap<string, readonly string[]>) {
  const summary = facets.get(EPIC_SUMMARY_FACET)?.[0];
  const completeIn = facets.get(EPIC_COMPLETE_FACET);
  const retryAt = facets.get(EPIC_RETRY_FACET)?.[0];
  return {
    ...(summary === undefined ? {} : { epicWorkSummary: summary }),
    ...(completeIn?.length ? { epicWorkCompleteIn: completeIn } : {}),
    ...(retryAt === undefined
      ? {}
      : {
          epicWorkRetryAtMs: storedInteger(Number(retryAt), "epic work retry"),
        }),
  };
}

export type FacetedRow = StoredRow & { readonly facets: string };

/** One statement reads the row and its facets, so a writer cannot come between. */
const facets = sql`(SELECT COALESCE(json_group_array(json_array(facet,value_text)),'[]')
  FROM (SELECT facet,value_text FROM item_facet AS f
    WHERE f.p=i.p AND f.item=i.item AND f.facet<>${EPIC_CHILD_FACET}
    ORDER BY facet,value_text)) AS facets`;
const columns = sql.raw(
  [
    "p",
    "item",
    "source_kind",
    "pr_number",
    "evidence_rev",
    "family_revision",
    "presence",
    ...FACT_COLUMNS,
  ]
    .map((column) => `i.${column}`)
    .join(","),
);
export const sourceItemFields = sql`${columns},${facets}`;

export function decodeFacets(
  body: string,
): ReadonlyMap<string, readonly string[]> {
  const values = new Map<string, string[]>();
  const pairs = parseStoredJson(body);
  if (!Array.isArray(pairs))
    throw new HubStorageError("invalid-database", "invalid stored Hub facets");
  for (const pair of pairs as readonly [string, string][]) {
    const [name, value] = pair;
    values.set(name, [...(values.get(name) ?? []), value]);
  }
  return values;
}

export function decodeItem(row: FacetedRow): SourceItemView {
  return viewOf(decodeRow(row), decodeFacets(row.facets));
}

/** The requirements a confirmed decision was reported under. */
function requirementsOf(
  db: Queries,
  { partition, item }: SourceItemRef,
  sourceRevision: number,
): string | null {
  const event = first<{ digest: string | null }>(
    db,
    sql`SELECT json_extract(body,'$.requirementsDigest') AS digest FROM event_record
      WHERE p=${partition} AND family='approval' AND entity=${observationEntity("trusted", item)}
        AND revision=${sourceRevision}`,
  );
  if (!event)
    throw new HubStorageError(
      "invalid-database",
      "a confirmed approval has no evidence",
    );
  return event.digest;
}

/** The decision as it stands at `use.nowMs`, or undefined when it has expired,
 * was never confirmed, or is about another comparison or requirement. */
function approvalFor(
  db: Queries,
  use: ApprovalUse,
  row: ItemRow,
): LiveApproval | undefined {
  const { headSha, baseSha, baseRef, requirementsDigest, nowMs } = use;
  const approval = approvalOf(row);
  if (
    !approval ||
    approval.expiresAtMs === null ||
    approval.expiresAtMs <= nowMs ||
    row.unverified ||
    text(row, "head_sha") !== headSha ||
    text(row, "base_sha") !== baseSha ||
    approval.baseRef !== baseRef ||
    requirementsOf(db, use, approval.sourceRevision) !== requirementsDigest
  )
    return undefined;
  return {
    ...approval,
    expiresAtMs: approval.expiresAtMs,
    headSha,
    baseSha,
    requirementsDigest,
  };
}

export function sourceItemOperations(db: Queries) {
  return {
    /** The confirmed approval to rest an emission on. Ask again each time one
     * is about to be used: a decision that was live when it was read refuses
     * `stale-evidence` once it expires, or when anything it was bound to moved.
     * The refusal never says that no approval is required. */
    liveApproval(
      use: ApprovalUse,
    ):
      | { readonly ok: true; readonly value: LiveApproval }
      | { readonly ok: false; readonly code: "stale-evidence" } {
      const p = checkSourcePartition(use.partition);
      const key = identifier(use.item);
      safeInteger(use.nowMs, "nowMs");
      return readQuery(() => {
        const row = first<StoredRow>(
          db,
          sql`SELECT ${columns} FROM source_item AS i WHERE i.p=${p} AND i.item=${key}`,
        );
        const value = row && approvalFor(db, use, decodeRow(row));
        return value
          ? { ok: true, value }
          : { ok: false, code: "stale-evidence" };
      });
    },

    sourceItem(partition: string, item: string): SourceItemView | undefined {
      const p = checkSourcePartition(partition);
      const key = identifier(item);
      const known = itemFacts(db)?.items.get(sourceKey(p, key));
      if (known !== undefined)
        return known ? readQuery(() => decoded(known, decodeItem)) : undefined;
      return readQuery(() => {
        const row = first<FacetedRow>(
          db,
          sql`SELECT ${columns},${facets} FROM source_item AS i WHERE i.p=${p} AND i.item=${key}`,
        );
        return row && decodeItem(row);
      });
    },

    /** Items of the named repositories only. An item without a verified
     * binding is in no page and in no count. */
    boundSourceItems(partition: string, query: BoundItemsQuery): BoundItems {
      const p = checkSourcePartition(partition);
      const repositories = JSON.stringify(query.repositoryIds.map(identifier));
      const limit = pageLimit(query.limit);
      const after = query.after === undefined ? "" : identifier(query.after);
      const bound = sql`i.p=${p} AND i.repo IN (SELECT value FROM json_each(${repositories}))`;
      return readQuery(() => {
        // The count joins the page in one statement, so both describe the
        // same state and an empty page still carries it.
        const rows = db.all<
          { readonly total: bigint } & { [Key in keyof FacetedRow]: unknown }
        >(
          sql`SELECT counted.total,page.* FROM
              (SELECT COUNT(*) AS total FROM source_item AS i WHERE ${bound}) AS counted
            LEFT JOIN (SELECT ${columns},${facets} FROM source_item AS i
              WHERE ${bound} AND i.item>${after} ORDER BY i.item LIMIT ${limit}) AS page
            ORDER BY page.item`,
        );
        return {
          items: rows
            .filter((row) => row.item !== null)
            .map((row) => decodeItem(row as unknown as FacetedRow)),
          total: storedInteger(rows[0]?.total ?? 0, "bound item count"),
        };
      });
    },

    /** The namespaces a tracker keeps a row of this item ID under. An item
     * that moved has one for each place until a scan removes the old row. */
    issueNamespaces(
      partition: string,
      itemId: string,
    ): readonly (string | null)[] {
      const p = checkSourcePartition(partition);
      const id = identifier(itemId);
      return readQuery(() =>
        db
          .all<{ namespace: string | null }>(
            sql`SELECT json_extract(item,'$[0]') AS namespace FROM source_item
              WHERE p=${p} AND source_kind='issue' AND json_extract(item,'$[1]')=${id}
              ORDER BY item`,
          )
          .map(({ namespace }) => namespace),
      );
    },

    /** The issues of a tracker that the Hub has read under this key. */
    issuesKeyed(
      partition: string,
      issueKey: string,
    ): readonly { readonly namespace: string; readonly itemId: string }[] {
      const p = checkSourcePartition(partition);
      const key = identifier(issueKey);
      return readQuery(() =>
        db.all<{ namespace: string; itemId: string }>(
          sql`SELECT json_extract(item,'$[0]') AS namespace,
              json_extract(item,'$[1]') AS itemId FROM source_item
            WHERE p=${p} AND source_kind='issue' AND issue_key=${key}
              AND json_type(item,'$[0]')='text' AND json_type(item,'$[1]')='text'
            ORDER BY item`,
        ),
      );
    },

    /** The keys that trusted reads of a tracker's issues gave after `place`,
     * and where the next step begins while there are more. */
    issueKeysRead(
      partition: string,
      place: KeyPlace,
    ): {
      readonly keys: readonly { readonly item: string; readonly key: string }[];
      readonly next?: KeyPlace;
      readonly mark?: KeyMark;
      readonly reset?: true;
    } {
      const p = checkSourcePartition(partition);
      return readQuery(() => {
        if ("after" in place) return addedKeys(db, p, place);
        const mark = place.eventId ? undefined : topMark(db);
        const rows = db.all<{
          event_id: string;
          revision: bigint;
          item: string;
          key: string | null;
        }>(
          sql`SELECT o.event_id,o.revision,o.binding AS item,
              CASE WHEN json_valid(o.details) THEN json_extract(o.details,'$.observation.issueKey') END AS key
            FROM observation AS o
            WHERE o.p=${p} AND o.source='tracker' AND o.event_id<${TRUSTED_END}
              AND (o.event_id,o.revision)>(${place.eventId || TRUSTED},${place.revision})
            ORDER BY o.event_id NULLS LAST,o.revision NULLS LAST LIMIT ${KEYS_PER_STEP}`,
        );
        const last = rows.length === KEYS_PER_STEP ? rows.at(-1) : undefined;
        return {
          keys: rows.flatMap(({ item, key }) => (key ? [{ item, key }] : [])),
          ...(mark && { mark }),
          ...(last && {
            next: {
              eventId: last.event_id,
              revision: storedInteger(last.revision, "observation.revision", 1),
            },
          }),
        };
      });
    },

    sourceLinks(partition: string, item: string): readonly SourceLink[] {
      const p = checkSourcePartition(partition);
      const key = identifier(item);
      return readQuery(() => itemLinks(db, p, key));
    },
  };
}
