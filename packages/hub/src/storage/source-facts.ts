// Scope: the fact families one observation reports, and the columns, presence
// and facets each sets. Pure: the projection decides what it may replace.
import type {
  ForgeObservation,
  TrackerObservation,
} from "@jig/protocol/contract";
import { type SQL, sql } from "drizzle-orm/sql";
import { canonicalJson, trackerPartition } from "./records.ts";
import type {
  FieldPresence,
  SourceCoverage,
  SourceItemRef,
  SourceTrust,
} from "./source-model.ts";
import type { SourceObservation } from "./source.ts";

export type Cell = string | number | null;

/** The columns of `source_item` that observations decide. */
export const FACT_COLUMNS = [
  "source_state",
  "repo",
  "issue_key",
  "title",
  "workflow",
  "closed_ms",
  "priority",
  "epic_id",
  "parent_id",
  "assignee",
  "assignee_id",
  "author",
  "draft",
  "comments",
  "unresolved",
  "mergeable_state",
  "ci_status",
  "additions",
  "deletions",
  "changed_files",
  "head_sha",
  "base_sha",
  "readiness_expires",
  "approval_base_ref",
  "approval_rev",
  "approval_observed_ms",
  "approval_expires",
  "approval_coverage",
  "forge_decision",
] as const;
export type FactColumn = (typeof FACT_COLUMNS)[number];
export type FactColumns = Record<FactColumn, Cell>;

export const EPIC_SUMMARY_FACET = "epic-work-summary";
export const EPIC_COMPLETE_FACET = "epic-work-complete";
export const EPIC_CHILD_FACET = "epic-work-child";
export const EPIC_RETRY_FACET = "epic-work-retry";
export const ISSUE_TYPE_FACET = "issue-type";
export const ISSUE_TYPE_UNREAD_FACET = "issue-type-unread";
/** A read said that the issue has no native type. */
export const ISSUE_TYPE_NONE_FACET = "issue-type-none";
export const PRIORITY_GAP_FACET = "issue-priority-gap";

export type ItemFacet =
  | "issue-label"
  | "issue-parent"
  | typeof EPIC_CHILD_FACET
  | typeof EPIC_SUMMARY_FACET
  | typeof EPIC_COMPLETE_FACET
  | typeof EPIC_RETRY_FACET
  | typeof ISSUE_TYPE_FACET
  | typeof ISSUE_TYPE_UNREAD_FACET
  | typeof ISSUE_TYPE_NONE_FACET
  | typeof PRIORITY_GAP_FACET
  | "pull-label"
  | "requested-reviewer"
  | "assignee";

interface FactField {
  /** The observation's own field name, which presence is recorded under. */
  readonly field: string;
  /** Undefined when the source omitted the field. */
  readonly value: unknown;
  readonly column?: FactColumn;
}

/** Facts one source reports and replaces together. */
export interface FactFamily {
  readonly family: string;
  readonly coverage: SourceCoverage;
  readonly fields: readonly FactField[];
  /** An omitted member keeps its value only while this column is unchanged. */
  readonly anchor?: FactColumn;
  readonly facet?: {
    readonly name: ItemFacet;
    readonly values: readonly string[];
  };
  readonly blockedBy?: readonly SourceItemRef[];
}

/** Where a set of facts comes from. */
export interface FactSource {
  readonly trust: SourceTrust;
  readonly coverage: SourceCoverage;
  /** Its history disagrees with the events kept from earlier reads. */
  readonly disputed?: boolean;
  /** When the first thing the read rests on expires, if anything does. */
  readonly evidenceExpiresAtMs?: number;
}

/** A disputed history says nothing about what it is missing. Neither does one
 * from a report whose own coverage was withdrawn over a dispute. */
function historyCoverage(
  history: { readonly coverage: SourceCoverage } | undefined,
  { coverage, disputed }: FactSource,
): SourceCoverage {
  return disputed || coverage === "unknown" || !history
    ? "unknown"
    : history.coverage;
}

export const APPROVAL_FAMILY = "approvalEvidence";
export const HISTORY_FAMILY = "deliveryHistory";
export const CHECKS_FAMILY = "checks";
export const REPOSITORY_FAMILY = "repository";

/** A confirmed decision is live for at most ten minutes from its observation. */
const APPROVAL_LIFETIME_MS = 600_000;

/** When a decision observed now stops being evidence, or null when what it
 * rests on had already expired. */
function approvalExpiry(
  observedAtMs: number,
  evidenceExpiresAtMs = Number.POSITIVE_INFINITY,
): number | null {
  const expiresAtMs = Math.min(
    observedAtMs + APPROVAL_LIFETIME_MS,
    evidenceExpiresAtMs,
  );
  return expiresAtMs > observedAtMs ? expiresAtMs : null;
}

export function presenceOf(value: unknown): FieldPresence {
  if (value === undefined) return "absent";
  if (value === null) return "null";
  return Array.isArray(value) && value.length === 0 ? "empty" : "value";
}

export function issueItem(namespace: string | null, itemId: string): string {
  return canonicalJson([namespace, itemId]);
}

export function pullItem(prNumber: number): string {
  return canonicalJson(["pull", prNumber]);
}

function field(
  coverage: SourceCoverage,
  name: string,
  value: unknown,
  column?: FactColumn,
): FactFamily {
  return {
    family: name,
    coverage,
    fields: [{ field: name, value, ...(column ? { column } : {}) }],
  };
}

/** A qualified parent displaces the local number. Keep both representations
 * under one deciding revision, including when a later read clears the parent. */
function parentFacts(
  o: TrackerObservation,
  coverage: SourceCoverage,
): FactFamily {
  const { parentIssueId, parentIssueRef, sourceRevision } = o;
  return {
    ...field(
      coverage,
      "parentIssueId",
      parentIssueRef === undefined ? parentIssueId : null,
      "parent_id",
    ),
    facet: {
      name: "issue-parent",
      values: parentIssueRef
        ? [`${sourceRevision}:${canonicalJson(parentIssueRef)}`]
        : [],
    },
  };
}

/** A family is reported when the source supplied any of its fields. */
function reported(families: readonly FactFamily[]): readonly FactFamily[] {
  return families.filter(({ fields }) =>
    fields.some(({ value }) => value !== undefined),
  );
}

/** Whether `labels` holds `name`, compared without regard to case. */
export function holds(labels: readonly unknown[], name: string): boolean {
  const wanted = name.toLowerCase();
  return labels.some((label) => String(label).toLowerCase() === wanted);
}

/** Whether the stored tracker read in `details` states the issue closed: by
 * its state, its close time or a finished workflow. */
export const readsClosed = (details: SQL) =>
  sql`(json_extract(${details},'$.observation.state')='closed'
    OR json_extract(${details},'$.observation.closedAtMs') IS NOT NULL
    OR json_extract(${details},'$.observation.workflowState') IN ('done','cancelled'))`;

export function trackerFactFamilies(
  o: TrackerObservation,
  source: FactSource,
): readonly FactFamily[] {
  const { coverage } = source;
  return reported([
    {
      family: "state",
      coverage,
      anchor: "source_state",
      fields: [
        { field: "state", value: o.state, column: "source_state" },
        { field: "workflowState", value: o.workflowState, column: "workflow" },
        { field: "closedAtMs", value: o.closedAtMs, column: "closed_ms" },
      ],
    },
    field(coverage, "issueKey", o.issueKey, "issue_key"),
    field(coverage, "title", o.title, "title"),
    field(coverage, "priority", o.priority, "priority"),
    field(coverage, "epicId", o.epicId, "epic_id"),
    parentFacts(o, coverage),
    field(coverage, "assignee", o.assignee, "assignee"),
    field(
      coverage,
      "assigneeId",
      o.assigneeId !== undefined
        ? o.assigneeId
        : o.assignee === undefined
          ? undefined
          : null,
      "assignee_id",
    ),
    {
      ...field(coverage, "assignees", o.assignees),
      facet: { name: "assignee", values: o.assignees ?? [] },
    },
    {
      ...field(coverage, "issueLabels", o.issueLabels),
      facet: { name: "issue-label", values: o.issueLabels ?? [] },
    },
    {
      ...field(coverage, "blockedBy", o.blockedBy),
      blockedBy: (o.blockedBy ?? []).map((blocker) => ({
        partition: trackerPartition(blocker.trackerInstanceId),
        item: issueItem(blocker.namespace, blocker.issueId),
      })),
    },
    field(
      historyCoverage(o.deliveryHistory, source),
      HISTORY_FAMILY,
      o.deliveryHistory,
    ),
  ]);
}

/** The forge's own answer, copied as reported. Reviews are never counted into
 * a decision. Only a complete trusted read keeps one live, and only while no
 * kept review contradicts it. */
function approvalFacts(
  o: ForgeObservation,
  source: FactSource,
): readonly FactFamily[] {
  const { trust, coverage, disputed, evidenceExpiresAtMs } = source;
  const evidence = o.approvalEvidence;
  if (!evidence) return [];
  const live =
    trust === "trusted" &&
    coverage === "complete" &&
    !disputed &&
    evidence.forgeDecision !== "unavailable";
  const known = historyCoverage(evidence, source);
  const column = (name: FactColumn, value: Cell): FactField => ({
    field: APPROVAL_FAMILY,
    value,
    column: name,
  });
  return [
    {
      family: APPROVAL_FAMILY,
      coverage: known,
      fields: [
        column("approval_base_ref", evidence.baseRef),
        column("approval_rev", o.sourceRevision),
        column("approval_observed_ms", o.observedAtMs),
        column(
          "approval_expires",
          live ? approvalExpiry(o.observedAtMs, evidenceExpiresAtMs) : null,
        ),
        column("approval_coverage", known),
        column("forge_decision", evidence.forgeDecision),
        { field: APPROVAL_FAMILY, value: evidence },
      ],
    },
  ];
}

export function forgeFacts(
  o: ForgeObservation,
  source: FactSource,
): readonly FactFamily[] {
  const { coverage } = source;
  return reported([
    {
      family: "comparison",
      coverage,
      fields: [
        { field: "headSha", value: o.headSha, column: "head_sha" },
        { field: "baseSha", value: o.baseSha, column: "base_sha" },
      ],
    },
    {
      family: "state",
      coverage,
      anchor: "source_state",
      fields: [
        { field: "state", value: o.state, column: "source_state" },
        {
          field: "landed",
          value: o.landed?.occurredAtMs,
          column: "closed_ms",
        },
      ],
    },
    field(coverage, "mergeableState", o.mergeableState, "mergeable_state"),
    field(
      coverage,
      "unresolvedThreadCount",
      o.unresolvedThreadCount,
      "unresolved",
    ),
    field(coverage, "title", o.title, "title"),
    field(coverage, "author", o.author, "author"),
    {
      ...field(coverage, "assignees", o.assignees),
      facet: { name: "assignee", values: o.assignees ?? [] },
    },
    field(coverage, "isDraft", o.isDraft, "draft"),
    field(coverage, "commentCount", o.commentCount, "comments"),
    {
      family: "size",
      coverage,
      fields: [
        { field: "additions", value: o.additions, column: "additions" },
        { field: "deletions", value: o.deletions, column: "deletions" },
        {
          field: "changedFiles",
          value: o.changedFiles,
          column: "changed_files",
        },
      ],
    },
    {
      ...field(coverage, "pullLabels", o.pullLabels),
      facet: { name: "pull-label", values: o.pullLabels ?? [] },
    },
    {
      ...field(coverage, "requestedReviewers", o.requestedReviewers),
      facet: {
        name: "requested-reviewer",
        values: o.requestedReviewers ?? [],
      },
    },
    ...approvalFacts(o, source),
  ]);
}

/** The fact families an observation carries, whoever decides them. */
export function reportedFamilies(input: SourceObservation): readonly string[] {
  switch (input.kind) {
    case "tracker":
      return trackerFactFamilies(input.observation, input).map((f) => f.family);
    case "forge":
      return forgeFacts(input.observation, input).map((f) => f.family);
    case "ci":
      return [CHECKS_FAMILY];
  }
}
