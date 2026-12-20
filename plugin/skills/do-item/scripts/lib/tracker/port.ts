/**
 * The issue-tracker port: what the issue-pickup and PR-drive skills ask of an
 * issue tracker, independent of which tracker answers.
 *
 * Callers depend on this interface only. An adapter (one per tracker: Linear
 * in `linear.ts`, GitHub Issues in `github/`, Jira Cloud in `jira/`) implements it, and `index.ts`
 * picks the adapter the consumer names in `issue_tracker.adapter`. Adding a tracker means adding an
 * adapter and registering it; no caller changes.
 *
 * Every read either returns what it was asked for or throws with a reason. A
 * shorter population is never presented as complete: the fleet metrics built
 * on these reads would otherwise report a partial read as an improvement.
 */

import {
  type DependencyState,
  type IssueRelation,
  RELATION_TYPES,
  type RelationMigration,
  type RelationType,
  type TrackerVisibility,
  UNRELATE_TYPES,
  type UnrelateType,
} from "./relation-port.ts";
export {
  type DependencyState,
  type IssueRelation,
  RELATION_TYPES,
  type RelationMigration,
  type RelationType,
  UNRELATE_TYPES,
  type UnrelateType,
};
import type { StoreHealth } from "./unavailable.ts";
import type { TrackerScopeProbe } from "./scope-probe.ts";
import type { TrackerAssignmentWindow } from "./assignment-window.ts";
import type { TrackerAttachments } from "./attachment.ts";
import type { TrackerBlockedFields } from "./blocked-port.ts";
import type { TrackerFootprints } from "./footprint-port.ts";
import type {
  FoundComment,
  IssueComment,
  IssueComments,
  TrackerCommentEdits,
  TrackerUser,
} from "./comment-port.ts";
import type { DispatchSource } from "./dispatch-source.ts";
export type { DispatchRawIssue, DispatchSource } from "./dispatch-source.ts";
import type { PoolScopeCounts } from "./pool-counts.ts";
import type {
  IssueFact,
  LabelledIssueState,
  LedgerIssue,
  StartedIssueActivity,
  WindowSpec,
} from "./fleet-facts.ts";
export type {
  IssueFact,
  LabelledIssueState,
  LedgerIssue,
  StartedIssueActivity,
  WindowSpec,
};
/**
 * The workflow states the skills reason about, by role; `issue_tracker.states`
 * maps each to the tracker's name. `pr_open` is work with an open pull request;
 * `in_review` is merged and parked. `blocked` is started work whose drive
 * stopped on parked work: only the ledger projection or a person moves it.
 */
export const CANONICAL_STATES = [
  "triage",
  "backlog",
  "todo",
  "in_progress",
  "pr_open",
  "blocked",
  "in_review",
  "ops_pending",
  "done",
  "canceled",
  "duplicate",
] as const;

/** The state categories of an issue that is not finished: triaged, waiting or in progress. */
export const OPEN_STATE_TYPES = [
  "triage",
  "backlog",
  "unstarted",
  "started",
] as const;

export type CanonicalState = (typeof CANONICAL_STATES)[number];

/**
 * The states a repository may leave without a name. An unset one is never
 * moved to and never read back: an item that would enter it stays where it is.
 */
export const OPTIONAL_STATES = [
  "pr_open",
  "blocked",
] as const satisfies ReadonlyArray<CanonicalState>;

export type OptionalState = (typeof OPTIONAL_STATES)[number];

/** A canonical state that always has a name. */
export type RequiredState = Exclude<CanonicalState, OptionalState>;

/** Canonical state → the tracker's name; `null` for an optional state left unset. */
export type StateNames = Record<RequiredState, string> &
  Record<OptionalState, string | null>;

/** A workflow map; a type may explicitly omit any state. */
export type StateMap = Record<CanonicalState, string | null>;

/** The native issue type, independently of the repository's work-type facet. */
export type StateContext = string | { nativeType: string | null } | null;

/** With issue context, any state may be absent from that workflow. */
export interface StateNameOf {
  <S extends CanonicalState>(
    state: S,
  ): S extends OptionalState ? string | null : string;
  (state: CanonicalState, issue: StateContext): string | null;
}

/** `StateNameOf` over a configured mapping. */
export function stateNameIn(states: StateNames): StateNameOf {
  return ((state: CanonicalState) => states[state]) as StateNameOf;
}

/** Every workflow map, or the repository map for adapters with one workflow. */
export function trackerStateMaps(
  tracker: Pick<Tracker, "stateName" | "stateMaps">,
): StateMap[] {
  return (
    tracker.stateMaps?.() ?? [
      Object.fromEntries(
        CANONICAL_STATES.map((state) => [state, tracker.stateName(state)]),
      ) as StateMap,
    ]
  );
}

/**
 * The states an item someone works on is in: `in_progress`, and `pr_open`
 * when the repository gives it a name of its own. The dispatcher's stall and
 * double-claim watch reads these. A `pr_open` named like `in_review` is left
 * out: merged items wait under that name too, and would read as stalled work.
 */
export function workingStates(
  tracker: Pick<Tracker, "stateName" | "stateMaps">,
  context?: StateContext,
): CanonicalState[] {
  const maps =
    context === undefined
      ? trackerStateMaps(tracker)
      : [
          Object.fromEntries(
            CANONICAL_STATES.map((state) => [
              state,
              tracker.stateName(state, context),
            ]),
          ) as StateMap,
        ];
  const working = new Set<CanonicalState>();
  for (const map of maps) {
    if (map.in_progress !== null) working.add("in_progress");
    const prOpen = map.pr_open?.trim().toLowerCase();
    const parked = [map.in_review, map.ops_pending].map((name) =>
      name?.trim().toLowerCase(),
    );
    if (prOpen !== undefined && !parked.includes(prOpen))
      working.add("pr_open");
  }
  return ["in_progress", "pr_open"].filter((state) =>
    working.has(state as CanonicalState),
  ) as CanonicalState[];
}

/** Whether this issue is actively worked in its own workflow. */
export function isWorkingIssue(
  tracker: Pick<Tracker, "stateName" | "stateMaps">,
  issue: Pick<IssueSummary, "nativeType" | "state">,
): boolean {
  const context = issue.nativeType ?? null;
  return workingStates(tracker, context).some(
    (state) =>
      tracker.stateName(state, context)?.trim().toLowerCase() ===
      issue.state.name.trim().toLowerCase(),
  );
}

/**
 * A workflow state as the tracker reports it: its display name and its
 * category. Categories follow the common tracker vocabulary: `triage`,
 * `backlog`, `unstarted`, `started`, `completed`, `canceled`, `duplicate`.
 * An empty `type` means the tracker reported no category.
 */
export interface IssueState {
  name: string;
  type: string;
}

/** A related issue as a listing returns it (a child, a parent). */
export interface IssueSummary {
  /** The tracker's native issue type, where workflows depend on it. */
  nativeType?: string | null;
  identifier: string;
  title: string;
  state: IssueState;
  /** Absent when the listing does not carry labels. */
  labels?: string[];
}

// ── Issue facets ───────────────────────────────────────────────────────────

/**
 * The facts every issue carries beside its labels: what kind of work it is,
 * how soon it matters and how much work it is (plugin/protocol/tracker-facets.md). The interface holds each as a canonical value; where
 * the tracker keeps it (its store) is configuration, `issue_tracker.facets`.
 */
export const FACETS = ["type", "priority", "size"] as const;

export type Facet = (typeof FACETS)[number];

/**
 * An issue's facets. `type` is a type name of the repository's label
 * taxonomy (or, with none, a work type) and `size` a label of its size
 * group, each `null` for none; `priority` is 0 (none), then 1 (urgent) to 4
 * (low).
 */
export interface FacetValues {
  type: string | null;
  priority: number;
  size: string | null;
}

/** One issue with what issue pickup reads off it. */
export interface Issue extends FacetValues {
  /** The tracker's own id (may equal `identifier`). */
  id: string;
  /** The human key: `<TEAM>-<n>` on Linear, `#<n>` on GitHub (`keys.ts`). */
  identifier: string;
  title: string;
  description: string;
  url: string | null;
  updatedAt?: string;
  /** When the tracker archived this issue, or null when it is still writable. */
  archivedAt?: string | null;
  state: IssueState;
  /** Several distinct configured workflow labels are present on this open issue. */
  conflictingWorkflowLabels?: true;
  labels: string[];
  /**
   * The tracker's own type for the issue (GitHub's issue types: `Bug`,
   * `Feature`, `Task`, or an organization's own), or `null` when the issue
   * has none or the tracker has no issue types (Linear). Read-only: the type
   * facet (`type`) is the value callers decide with.
   */
  nativeType: string | null;
  /** Its label or native issue type identifies it as an epic (`shared/tracker-labels.ts`). */
  isEpic: boolean;
  parent: { identifier: string; title?: string } | null;
  children: IssueSummary[];
  assignee: string | null;
  project: string | null;
}

export type { BlockedFields } from "./blocked-port.ts";

export type {
  CommentFact,
  FoundComment,
  IssueComment,
  IssueComments,
  TrackerUser,
} from "./comment-port.ts";

// ── Candidate pools ────────────────────────────────────────────────────────

/** The state categories of an issue that is finished one way or another. */
export { CLOSED_STATE_TYPES } from "../../../../../shared/linear-queue-selection.ts";

/**
 * An issue as a candidate pool reads it: what deciding whether it may join a
 * batch, and ranking it, takes. Ids sit beside names because a name can be
 * renamed or shared (two people with one display name, several workflow
 * states of one category), and a claim re-check compares ids.
 */
export interface PoolIssue {
  /** The tracker's own issue type, where the read took it (type-specific workflows, `isEpic`). */
  nativeType?: string | null;
  /** Labels omitted from display that still count for selection and migration. */
  hiddenLabels?: string[];
  /** Caveats about how this candidate listing was read, for the dispatcher's detail. */
  readWarnings?: string[];
  /** Nonempty native/field stores whose values have no canonical mapping. Never overwrite them through a canonical move. */
  unmappedFacets?: Facet[];
  /** Empty facets absent from both screens when checked for diagnostics. */
  unavailableFacets?: Facet[];
  identifier: string;
  title: string;
  url: string | null;
  /** 0 = none, then 1 (urgent) to 4 (low). */
  priority: number;
  /** The type facet; `null` = none. */
  type: string | null;
  /** The size facet; `null` = none. */
  size: string | null;
  createdAt: string;
  updatedAt?: string;
  /** Immutable timestamp of the issue's latest terminal transition, when closed and supported by the adapter. */
  terminalAt?: string | null;
  state: IssueState & { id: string };
  assignee: { id: string; name: string } | null;
  /** Number of assignees where the tracker supports more than one and the read counted them. */
  assigneeCount?: number;
  labels: string[];
  /** The issue is an epic, as `Issue.isEpic`. */
  isEpic: boolean;
  /** The issue has at least one child that is not closed. */
  hasOpenChildren: boolean;
  /** Whether any sub-issue exists, including finished ones. */
  hasChildren?: boolean;
  /**
   * Nested lists the read could not take in full; non-empty means partial.
   * `labels` here means a label the caller tests for may be missing.
   */
  truncated: string[];
}

/**
 * Who made an issue's current assignment, as `assignedBy` reads it from the
 * tracker's history, or its latest move into its current state, as
 * `stateChangedBy` reads it. `trusted` is set when that user may start work
 * on the team's issues: a non-guest member of the team (Linear), someone
 * with write access to the repository (GitHub), or a person's Atlassian
 * account that can be assigned issues in the project (Jira).
 */
export interface Assigner {
  id: string;
  name: string;
  trusted: boolean;
}

/** Which open issues a pool holds, by label and by facet. */
export interface PoolQuery {
  /** Each list must match: the issue carries at least one label of each. */
  withSomeOf: string[][];
  /** The issue carries none of these labels. */
  withNoneOf?: string[];
  /**
   * Narrowed by facet, wherever each is kept: `oneOf` keeps an issue whose
   * value of each facet named is in its list; `missing` keeps an issue that
   * has no value for at least one facet listed.
   */
  facets?: {
    oneOf?: Partial<Record<"type" | "size", string[]>>;
    missing?: Facet[];
  };
}

/** Which page of the incomplete open issues `incompleteIssues` reads. */
export interface IncompleteQuery {
  /** The facets an issue must carry; one lacking any of them is incomplete. */
  missing: Facet[];
  /** Labels a facet's store has retired; an issue carrying one is listed too. */
  retired: string[];
  /** A page's or an issue's cursor, which reads on after it; absent for the first page. */
  after?: string | null;
  /** The most issues one page holds, 1 to 100. */
  limit: number;
  /** List the started open issues instead, which the sweep lists without moving them. */
  started?: boolean;
}

/** An open issue `incompleteIssues` lists, by key, never by its content. */
export interface IncompleteIssue {
  identifier: string;
  url: string | null;
  state: IssueState;
  /** The listed facets it has no value for. */
  missing: Facet[];
  /** The retired labels it carries. */
  retired: string[];
  /** The cursor that reads on after this issue, kept by the sweep between runs. */
  cursor: string;
}

type FacetCount = { required: number; lacking: number; unavailable?: number };

/**
 * One page of `incompleteIssues`, and the tracker's counts over every open
 * issue outside triage, never over the page: per facet, how many must carry
 * it (an epic is not counted for size) and how many of those lack it.
 */
export interface IncompletePage {
  issues: IncompleteIssue[];
  /** The cursor of the next page; `null` after the last. */
  next: string | null;
  counts: Partial<Record<Facet, FacetCount>>;
}

/** Where a tracker keeps a facet. */
export type FacetStoreKind = "native" | "field" | "label";

/**
 * How long a facet read may run, and how its caller stops it: an aborted
 * `signal`, or a `deadline` passed, ends the request in flight, starts no
 * further request or page, and fails the read.
 */
export interface FacetReadOptions {
  /** Receive listing caveats directly instead of on each issue, even for an empty result. */
  onWarning?: (message: string) => void;
  signal?: AbortSignal;
  /** Epoch milliseconds. */
  deadline?: number;
  /** `facetStores` only: read the organization's issue types and fields; default true. */
  discovery?: boolean;
  /** Share one census across pages in a single sweep; a fresh object starts a fresh read. */
  census?: object;
}

/** One facet's store as `facetStores` reports it. */
export interface FacetStoreReport {
  facet: Facet;
  /** `null` when the repository has no such facet (no size group). */
  store: FacetStoreKind | null;
  /**
   * Why: named by `issue_tracker.facets` (`configured`); kept in labels by
   * one of today's keys or by the labels its issues carry (`kept in
   * labels`); selected by the GitHub default from what detection read
   * (`detected`); the adapter's default; or in `conflict`, with labels and
   * native values both present and no store named, so its reads and writes
   * fail closed (`store` is then `null`, and `problem` names both stores).
   */
  why:
    | "configured"
    | "kept in labels"
    | "detected"
    | "default"
    | "conflict"
    | "no facet";
  /** The field a `field` store keeps the facet in; native priority on GitHub is its `Priority` field. */
  field?: string;
  /** The canonical values, and the tracker value or label each is kept as. */
  values?: Record<string, string>;
  /**
   * A configured native or field store: whether it resolves with the access
   * its own reads and writes use. A failed store fails its reads and writes.
   */
  health?: StoreHealth;
  /** What detection saw for a facet whose store is not named; it chooses nothing. */
  detection?: FacetDetection;
  /** The configuration line that names the store in force, for a facet that does not name one. */
  pin?: string;
  /**
   * For a facet kept in labels: the tracker's own field it could move to,
   * from detection or the organization's discovery; `null` for none.
   */
  moveTo?: { store: FacetStoreKind; field?: string } | null;
  /** Why the facet cannot be read or written, such as a taxonomy that fails its lint. */
  problem?: string;
}

/**
 * Detection's evidence for one facet: whether issues carry its labels, or a
 * value in the tracker's own field, and the field the repository could move
 * to. A read that failed is an error, never an absent field.
 */
export type FacetDetection =
  | {
      status: "read";
      labelEvidence: boolean;
      nativeEvidence: boolean;
      /** The store the facet could move to, or `null` for none. */
      candidate: { store: FacetStoreKind; field?: string } | null;
      /** Why the tracker's own field does not qualify, when it does not. */
      candidateProblem?: string;
      /** What the GitHub default selects from this evidence. */
      wouldSelect: FacetStoreKind | "conflict";
      /** Whether this answer came from the machine-local detection cache. */
      cached?: boolean;
    }
  | { status: "failed"; error: string; unavailable: boolean };

/** Every facet's store, and what the tracker's organization offers. */
export interface FacetStores {
  facets: FacetStoreReport[];
  /**
   * The optional read of the organization's issue types and fields. Denied,
   * it is `unavailable` and fails nothing.
   */
  discovery:
    | {
        status: "read";
        credential: string;
        issueTypes: string[];
        fields: Array<{ name: string; dataType: string; options: string[] }>;
      }
    | { status: "unavailable"; credential: string; error: string }
    | { status: "none"; reason: string };
}

// ── Filing and planning ────────────────────────────────────────────────────

/**
 * A request refused before anything is written: input the operation cannot
 * take (`invalid`), a name that resolves to no tracker resource or several
 * (`unresolved`), or a change the tracker or configuration forbids (`refused`).
 * Every adapter throws it alike, so a caller tells its mistake from a failure.
 */
export class TrackerRequestError extends Error {
  // A declared field, not a parameter property: the repository's TypeScript
  // settings allow erasable syntax only.
  readonly code: "invalid" | "unresolved" | "refused";
  constructor(code: "invalid" | "unresolved" | "refused", message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * A new issue of this team. Labels are named; the adapter resolves each to
 * exactly one tracker label. `priority`: 0 = none, then 1 (urgent) to 4
 * (low). `type` and `size` are facet values, written to the store each is
 * kept in. `parent` is an issue key; `project` a project's name.
 */
export interface NewIssue {
  title: string;
  description: string;
  labels: string[];
  type?: string;
  priority?: number;
  size?: string;
  parent?: string;
  project?: string;
}

/**
 * A change to an existing issue; an absent field stays as it is. `parent:
 * null` removes the parent, and `type: null` or `size: null` the facet's
 * value. Labels are added and removed by name, the rest of the issue's labels
 * kept.
 */
export interface IssuePatch {
  /** Exact labels of a label-kept facet to restore from a migration record. Must name only that facet's labels. */
  facetLabels?: Partial<Record<Facet, string[]>>;
  title?: string;
  description?: string;
  type?: string | null;
  priority?: number;
  size?: string | null;
  parent?: string | null;
  project?: string;
  addLabels?: string[];
  removeLabels?: string[];
}

// ── Served queues ──────────────────────────────────────────────────────────

/** A relation as a queue read carries it, with the other issue's state category; `null` when the read did not carry it. */
export interface QueueRelation extends IssueRelation {
  state: string | null;
}

/** An issue's parent as a queue read carries it: its pool form, its description, and its own parent's key. */
export interface QueueParent {
  issue: PoolIssue;
  description: string;
  parent: string | null;
}

/**
 * An assigned issue with what the served walk reads of it, in the same
 * request: its relations with each other issue's state, and its parent.
 */
export interface QueueIssue extends PoolIssue {
  /** Every relation, both directions; `null` when the read could not take them all (`listRelations` reads them). */
  relations: QueueRelation[] | null;
  /** The parent; `null` when it has none. */
  parent: QueueParent | null;
}

/** Which issues `changedSince` looks at: those assigned to `identity`, and those named by `keys` or whose parent is. */
export interface ChangeQuery {
  /** An ISO 8601 time: issues updated after it count. */
  since: string;
  /** Source-defined partitions may advance independently; missing entries use `since`. */
  watermarks?: Readonly<Record<string, string>>;
  /** Source tokens for facts already observed at each inclusive timestamp boundary. */
  boundaryRows?: Readonly<Record<string, ReadonlyArray<string>>>;
  identity: string;
  /** All people sharing this scope probe, when dispatch groups its queues. */
  identities?: ReadonlyArray<string>;
  keys: ReadonlyArray<string>;
}

/** What `changedSince` found: the issues that changed, whether that list is all of them, and a safe next-probe watermark. */
export interface ChangeAnswer {
  keys: string[];
  complete: boolean;
  latest: string | null;
  /** Safe boundaries for the source's partitions, retained only with a complete answer. */
  watermarks?: Readonly<Record<string, string>>;
  /** Source tokens for facts observed at each inclusive timestamp boundary. */
  boundaryRows?: Readonly<Record<string, string[]>>;
}

/**
 * A parent filed after the check that names it: its type and the key of its
 * own parent, if it has one, or `true` where the caller knows neither.
 */
export type PendingParent = true | { type: string; parent?: string };

/** A label an issue can carry, with the group it belongs to; `null` = none. */
export interface TrackerLabel {
  name: string;
  group: string | null;
}

/** Verified assignment, or why the queue must refresh after it failed. */
export type AssignmentResult =
  | { assigned: true }
  | { assigned: false; reason: "race" | "unverified" | "race-unverified" };

/** One tracker scoped to a Linear team, a GitHub repository or a Jira project. */
export interface Tracker
  extends TrackerAttachments,
    TrackerAssignmentWindow,
    TrackerBlockedFields,
    TrackerCommentEdits,
    TrackerFootprints,
    TrackerScopeProbe,
    TrackerVisibility {
  /** Native queue reads and this repository’s interpretation, for shared dispatch scopes. */
  readonly dispatchSource?: DispatchSource;
  /** The adapter name, as `issue_tracker.adapter` spells it. */
  readonly adapter: string;
  /**
   * Where the issues live, for messages: the team key on Linear, the
   * repository (`owner/name`) on GitHub.
   */
  readonly team: string;
  /**
   * Which installation `team` belongs to, when the same team key can exist on
   * more than one (a Jira site). Absent when the adapter has a single one.
   */
  readonly instance?: string;
  /**
   * Identifies the configuration that shapes the issues it returns (facet
   * stores and mappings); two trackers with equal keys and state names read
   * alike. Absent when the adapter applies none.
   */
  readonly configKey?: string;
  /**
   * Identifies the settings that decide who made an item ready and what
   * blocks it (a GitHub board, Jira's link types): a reading kept under one
   * key is valid for another tracker with the same key only. Absent when
   * the adapter has none.
   */
  readonly readinessKey?: string;
  /**
   * Whether `issueComments` names each comment's author
   * (`CommentFact.author`), so a person's answer on an item can be told
   * from another's and from this credential's own; absent when it cannot.
   */
  readonly commentAuthors?: boolean;
  /**
   * Whether batch and pool issue reads (`issuesByKeys`, `poolIssue`,
   * `poolIssues`) expose each closed issue's immutable terminal transition
   * timestamp (`terminalAt`). Absent or false means the adapter cannot supply
   * one, so acceptance watermarks fail closed for terminal children.
   */
  readonly terminalTimestamps?: boolean;
  /** The tracker's own name for a canonical state; `null` for an optional state left unset. */
  stateName: StateNameOf;
  /** Every effective workflow map, including the repository default; absent for one workflow. */
  stateMaps?(): StateMap[];
  /**
   * Resolves when the tracker answers for this team: the credential works and
   * the team (Linear) or repository (GitHub) exists. Reads no issue. An
   * aborted `signal` ends the request in flight.
   */
  reach(signal?: AbortSignal): Promise<void>;

  // ── Issue pickup ──
  /** One issue with its labels and children; `null` when it does not exist. */
  getIssue(key: string, signal?: AbortSignal): Promise<Issue | null>;
  /** The read-only status needed before posting a follow-up reference comment. */
  archiveStatus?(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ archivedAt: string | null } | null>;
  /** Complete labels, workflow state and verified size for an item linked to a delegated merge. */
  mergeItemEvidence?(
    key: string,
    signal?: AbortSignal,
  ): Promise<{
    labels: string[];
    size: string | null;
    state: PoolIssue["state"];
  } | null>;
  /** Every comment on an issue, oldest first. */
  listComments(key: string, signal?: AbortSignal): Promise<IssueComment[]>;
  /** Every child of an issue. */
  listChildren(key: string, signal?: AbortSignal): Promise<IssueSummary[]>;
  /** Move an issue to a canonical state. */
  transition(
    key: string,
    state: CanonicalState,
    signal?: AbortSignal,
  ): Promise<void>;
  /**
   * Post a comment. `issue` is a key or the tracker's own id. An aborted
   * `signal` ends the request in flight and starts no further one.
   */
  postComment(issue: string, body: string, signal?: AbortSignal): Promise<void>;

  // ── Fleet metrics ──
  // A read by the epic label (`issue_tracker.labels.epic`) also takes the
  // issues of the native types `issue_tracker.labels.epic_types` lists.
  /** Issues of this team named by key; a key that resolves to nothing is absent. */
  issuesByKeys(
    keys: ReadonlyArray<string>,
    signal?: AbortSignal,
  ): Promise<Map<string, IssueFact>>;
  /** Issues created (or completed) in a window, optionally of one label. */
  issuesInWindow(query: {
    label?: string;
    createdIn?: WindowSpec;
    completedIn?: WindowSpec;
    signal?: AbortSignal;
  }): Promise<IssueFact[]>;
  /** Every started issue of a label, with each child's last update (`childless`: none read). */
  startedIssueActivity(
    label: string,
    signal?: AbortSignal,
    childless?: boolean,
  ): Promise<StartedIssueActivity[]>;
  /** Comments containing `text`, on this team's issues of a label, created in a window. */
  commentsContaining(query: {
    text: string;
    issueLabel: string;
    createdIn: WindowSpec;
  }): Promise<FoundComment[]>;
  /**
   * Every comment on one issue, with its trust (and, where `commentAuthors`,
   * its author, link and last edit), and the issue's tracker id, in the
   * order the tracker created them: two readers of one issue list its
   * comments in the same order, which the claim marker's earliest-wins rule
   * rests on.
   */
  issueComments(key: string, signal?: AbortSignal): Promise<IssueComments>;
  /** Delete a comment of the issue by its id (`CommentFact.id`). */
  deleteComment(key: string, id: string): Promise<void>;

  /**
   * The issues carrying `label`, or (when given) in `project`: the union, one
   * population. Throws when the label or project does not resolve to exactly
   * one tracker resource, since a mistyped name would silently halve it.
   */
  ledger(
    query: { label: string; project?: string },
    onPage?: (fetched: number) => void,
  ): Promise<LedgerIssue[]>;
  /**
   * Every issue of a label, with its state, and its description when
   * `withDescription` is set. An aborted `signal` ends the read in flight and
   * starts no further page.
   */
  labelledIssues(
    label: string,
    signal?: AbortSignal,
    withDescription?: boolean,
  ): Promise<LabelledIssueState[]>;

  // ── Candidate pools ──
  /**
   * This team's open issues matching `query`. Throws on an empty label list,
   * which would otherwise widen the pool to every open issue.
   */
  openIssues(query: PoolQuery): Promise<PoolIssue[]>;
  /** The open children, of this team, of one of this team's issues. */
  openChildren(key: string): Promise<PoolIssue[]>;
  /** One issue in pool form, whatever its state; `null` when it does not exist. */
  poolIssue(key: string, signal?: AbortSignal): Promise<PoolIssue | null>;
  /** Several issues in pool form in few requests; every key is answered, `null` for one that does not exist. Optional (`poolIssuesOf` reads singly). */
  poolIssues?(
    keys: ReadonlyArray<string>,
    signal?: AbortSignal,
  ): Promise<Map<string, PoolIssue | null>>;
  /** `assignedIssues` with each issue's relations and parent in one paged request. Optional (the served walk reads them singly without it). */
  queueIssues?(
    identity: string,
    states: ReadonlyArray<CanonicalState>,
    options?: FacetReadOptions,
  ): Promise<QueueIssue[]>;
  /** `poolIssues` with each issue's relations and parent; a key the tracker did not hold is absent. Optional. */
  queueIssuesByKey?(
    keys: ReadonlyArray<string>,
    options?: FacetReadOptions,
  ): Promise<Map<string, QueueIssue>>;
  /**
   * Whether any issue a served reading depended on changed since a time, in
   * one request (the tracker change probe). Optional: without it every
   * reading is a full one.
   */
  changedSince?(
    query: ChangeQuery,
    signal?: AbortSignal,
  ): Promise<ChangeAnswer>;
  /** This team's issues assigned to `identity` in a nonempty list of `states`. */
  assignedIssues(
    identity: string,
    states: ReadonlyArray<CanonicalState>,
    options?: FacetReadOptions,
  ): Promise<PoolIssue[]>;
  /**
   * Who made the assignment of `assignee` (default: the issue's current
   * assignee) to the issue, from the tracker's history. Throws with the reason
   * when the history cannot be read in full or holds no such assignment, so an
   * unknown assigner is never read as a trusted one. An adapter that can tell
   * the history's definite answer that no user made the assignment (it holds no
   * assignment of `assignee`, or one made by an integration or an automation)
   * throws `AssignerUnknown` for it, which a caller may keep until the issue
   * changes; any other throw is a read to try again. An issue that is no
   * longer assigned to that account is a definite absent answer too. An
   * aborted `signal` ends the read.
   */
  assignedBy(
    key: string,
    assignee?: string,
    signal?: AbortSignal,
  ): Promise<Assigner>;
  /** Ready-pool candidates in nonempty `states`, unassigned and in tracker
   * pool scope. Callers check all selectors after adapter pushdown. */
  unassignedIssues?(
    states: ReadonlyArray<CanonicalState>,
    options?: FacetReadOptions,
    query?: PoolQuery,
  ): Promise<PoolIssue[]>;
  /** The ready-pool population before selectors, read without issue details. */
  unassignedCount?(
    states: ReadonlyArray<CanonicalState>,
    options?: FacetReadOptions,
  ): Promise<number>;
  /**
   * Who made the issue's latest move into the state it is in now, from the
   * tracker's history; the issue's creator when the history holds no move into
   * it, since the issue was then created there. Throws with the reason when the
   * history cannot be read in full, or the state is one whose moves the tracker
   * does not record, so an unknown mover is never read as a trusted one.
   * Optional, beside `unassignedIssues`. An aborted `signal` ends the read.
   */
  stateChangedBy?(key: string, signal?: AbortSignal): Promise<Assigner>;
  /**
   * One page of this team's open issues not in triage and not yet started that
   * lack a value for a facet of `missing` (no size asked of an epic) or carry a
   * `retired` label, oldest first, with the cursor of the next page and the
   * counts over every open issue outside triage. The one read that returns part
   * of a population on purpose: a started issue is never listed, unless
   * `started` asks for the started ones alone. Throws on an unknown facet, a
   * facet the repository has no store for, or a `limit` outside 1 to 100.
   */
  incompleteIssues(
    query: IncompleteQuery,
    options?: FacetReadOptions,
  ): Promise<IncompletePage>;
  /**
   * Every open issue of this team, in pool form, read whole, with its
   * facets read from the stores this tracker keeps them in: the move
   * between two stores reads each issue through a tracker of each.
   */
  openPopulation(options?: FacetReadOptions): Promise<PoolIssue[]>;
  /** Optional comparison of open counts before and after the pool scope, without reading issues. */
  poolScopeCounts?(signal?: AbortSignal): Promise<PoolScopeCounts>;

  // ── Facets ──
  /**
   * Where each facet is kept and why, each configured native or field
   * store's health, and what detection and the organization's discovery
   * saw. A failed read is reported in its place; this report never moves a
   * facet to another store. `discovery: false` skips the organization read.
   */
  facetStores(options?: FacetReadOptions): Promise<FacetStores>;

  // ── Claiming ──
  /** The user this tracker's credential acts as: who "yourself" is. An aborted `signal` ends the request in flight. */
  viewer(signal?: AbortSignal): Promise<TrackerUser>;
  /** Every user the issue is assigned to; empty when nobody. */
  assignees(key: string, signal?: AbortSignal): Promise<TrackerUser[]>;
  /** Assign the issue to `user` alone, replacing any other assignee. */
  assign(key: string, user: TrackerUser): Promise<void>;
  /**
   * Assign an unassigned issue to `user` without losing a racing assignee:
   * GitHub adds the assignee; Linear and Jira, whose issues hold one
   * assignee and which offer no conditional write, assign and then verify
   * through the issue's history that the assignment replaced nobody, putting
   * back anyone it did replace. A failed result means refresh the queue.
   */
  assignUnassigned?(key: string, user: TrackerUser): Promise<AssignmentResult>;
  /**
   * The user an identity names, in the form `dispatch.identity` takes (a
   * GitHub login; a Linear user's email or display name; a Jira account
   * id, or an email or display name that matches one user). Throws a
   * `TrackerRequestError` (`unresolved`) when it names no user or several.
   */
  user(identity: string, signal?: AbortSignal): Promise<TrackerUser>;

  // ── Filing and planning ──
  /**
   * File an issue in this team. Throws before writing anything when a label,
   * the parent or the project does not resolve to exactly one tracker
   * resource, the priority is not an integer from 0 to 4, or a type or size
   * is no value of its facet or names nothing in the facet's store.
   */
  createIssue(
    issue: NewIssue,
  ): Promise<{ identifier: string; url: string | null }>;
  /**
   * What `createIssue` would file `issue` as: its labels and the native issue
   * type it is written with, resolved the way the write resolves them and
   * without writing. It throws when the parent could take no such child or
   * its placement cannot be told. Optional: a tracker that files the type the
   * caller names, as given, omits it.
   */
  filedAs?(
    issue: NewIssue,
    options?: { parentPending?: PendingParent },
  ): Promise<{ labels: string[]; nativeType: string | null }>;
  /**
   * Candidate facets absent from the type's create screen and, for an existing
   * issue, its edit screen. `editOnly` asks only the edit screen of
   * `issueKey`: what a change to that issue can write.
   */
  unavailableFacets?(
    nativeType: string | null,
    facets: readonly Facet[],
    issueKey?: string,
    signal?: AbortSignal,
    options?: { editOnly?: boolean },
  ): Promise<Facet[]>;
  /** Change an issue. Throws on an empty patch, and as `createIssue` does. */
  updateIssue(
    key: string,
    patch: IssuePatch,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Every label an issue of this team can carry. */
  listLabels(): Promise<TrackerLabel[]>;
  /**
   * This team's issues whose title or description contains `text`, ignoring
   * case; open ones only unless `includeClosed` is set. A tracker whose
   * search matches words (GitHub) returns what its search matches.
   */
  searchIssues(
    text: string,
    opts?: { includeClosed?: boolean },
  ): Promise<IssueSummary[]>;
  /** A dependency's state without issue details, extra tracker discovery, or child reads. */
  dependencyState?(
    key: string,
    signal?: AbortSignal,
  ): Promise<DependencyState | null>;
  /** Every relation of an issue, in both directions. */
  listRelations(key: string): Promise<IssueRelation[]>;
  /**
   * Record that `key` blocks `target`, relates to it, or is a duplicate of
   * it; for `duplicate`, `key` is the duplicate and `target` the issue that
   * stays, and the tracker may close `key`.
   */
  relate(
    key: string,
    type: RelationType,
    target: string,
    signal?: AbortSignal,
  ): Promise<void>;
  /**
   * Remove the record that `key` blocks `target`, in every form the tracker
   * holds it. True when one was removed; false, with nothing written, when
   * the tracker holds none. A failure may leave some of the records removed:
   * calling again removes what is left.
   */
  unrelate(
    key: string,
    type: UnrelateType,
    target: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  /**
   * Convert the relations this adapter once kept as text (GitHub's `related`
   * comments) into the tracker's own, and mark each text superseded. Only an
   * adapter that kept a relation as text has it. Safe to run again.
   */
  migrateRelations?(
    opts?: { dryRun?: boolean },
    signal?: AbortSignal,
  ): Promise<RelationMigration>;
}
