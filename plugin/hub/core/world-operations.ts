/**
 * The storage operations of the hub's world view
 * ([design/control-plane.md § The world view: events first, reconciled](../../../design/control-plane.md#the-world-view-events-first-reconciled)):
 * reading the deliveries not yet applied, writing a target's facts from a
 * delivery or an authoritative read, taking a marked target's read, the
 * targets the re-validation and the sweep read, the copy `read` answers
 * from, and the windowed counts that cap read-throughs. Each is declared
 * here by its name, its kind, its input and its result; the storage
 * implementation (`plugin/hub/storage/world-operations.ts`) holds the
 * statements behind each.
 */
import type { ChangeKind } from "./change-kinds.ts";
import type { JsonValue } from "./operations.ts";
import { operation } from "./storage.ts";
import type { GitHubReadHint } from "./webhook-operations.ts";

/**
 * What a target is: a pull request, a repository (its open pull requests,
 * open issues, recent merges and configuration), a Linear issue, or a
 * GitHub issue of a repository whose queue is on GitHub Issues.
 */
export type TargetKind = "pull" | "repo" | "linear" | "issue";

/** The target tracker issue `id` is held as. */
export const issueTarget = (id: string) => `linear:${id}`;

/** The target GitHub issue `number` of a repository partition is held as. */
export const githubIssueTarget = (number: number) => `issue:${number}`;

/** The target that confirms a complete team inventory. */
export const queueTarget = (team: string) => `queue:${team}`;

/** One fact to write: its name, its value (null clears it) and its source's version. */
export interface FactWrite {
  readonly fact: string;
  readonly value: JsonValue | null;
  readonly version: number;
}

/** A flag of a target, with the version its source gave it. */
export interface Flag {
  readonly value: boolean;
  readonly version: number;
}

/** Where a tracker issue is, with the version its source gave that. */
export interface Placement {
  /** The issue left every served queue: its content is cleared. */
  readonly departed: boolean;
  /** The issue's team key; null keeps the one held. */
  readonly scope: string | null;
  readonly version: number;
}

/** What one delivery or read says of one target. */
export interface TargetWrite {
  readonly target: string;
  readonly kind: TargetKind;
  /** Each fact at most once, at most 500. */
  readonly facts: readonly FactWrite[];
  /**
   * For an authoritative read: the prefixes of the facts the read lists in
   * full (`check:`), so a held fact under one the read no longer lists goes,
   * unless the copy wrote it since the read began. At most 20.
   */
  readonly replaces?: readonly string[];
  /** Whether the target is open, when this write says. */
  readonly open?: Flag;
  /** Whether the target carries the `drive` label, when this write says. */
  readonly driveLabel?: Flag;
  /** Marks the target to be read: once, 10 s after the first mark, at most 3 times a minute. */
  readonly mark?: boolean;
  /** Schedule details when a pull's head moves, including its first discovery when requested. */
  readonly markOnHeadChange?: "known" | "discovered";
  /** A check or status delivery applies only to its pull request's held head. */
  readonly forHead?: string;
  /** Where a tracker issue is, when this write says. */
  readonly placement?: Placement;
  /**
   * Kinds that moved whether or not a fact the copy keeps did: a comment
   * on the pull request, whose text the hub keeps no copy of.
   */
  readonly moved?: readonly ChangeKind[];
  /**
   * Confirm this target with the enclosing authoritative read's timestamp
   * even when it is not the read's primary target (for example an issue read
   * whole by a repository's bulk GraphQL listing).
   */
  readonly confirmed?: boolean;
}

/** One delivery's body row, applied or not. */
export interface DeliveryKey {
  readonly source: string;
  readonly deliveryId: string;
}

/**
 * Writes targets' facts in one transaction, then marks `applied` bodies
 * applied. A delivery (`read` null) writes a fact only when its version
 * is newer than the held one, keeping that version even when the value did
 * not move, and never its confirmation time; one at the held version with
 * another value cannot be placed, and marks its target to be read. An
 * authoritative read, begun at `read.at`, writes a fact unless the held one
 * is newer and says something else, and confirms each fact it writes at
 * `read.at`. A fact a read dropped, or one never held under a prefix a read
 * listed in full, takes a delivery only with a version after that read
 * began, and a read only if it began no earlier; a delivery that cannot be
 * ordered there marks the target. A restored fact keeps the newest version
 * it was ever given. A read confirms its target only when no held fact is
 * newer than its own, or written since it began under a prefix it lists in
 * full, and otherwise marks the target; it stamps the target swept when
 * `read.swept` is set. Each flag and the placement move by their own
 * version, under the same rule. A departed target holds no facts until a
 * placement brings it back: one newer than the held one that is also, from
 * a delivery, newer than the time the departure erased up to, or, from a
 * read, read by one begun no earlier than that time. A newer placement the
 * departure still bounds marks the target. It then takes no fact as old as
 * the departure. `changed` lists, per target, the facts whose value moved.
 * A pull request or tracker issue whose facts moved, or whose write names
 * `moved` kinds, has its version bumped in the partition's change log in
 * the same transaction (`change-kinds.ts` says which kind each fact is);
 * `bumped` counts those bumps. When `applied` is nonempty,
 * `heldBodyBytes` is the partition's unapplied body total after that
 * transaction.
 */
export const writeWorld = operation<
  {
    readonly writes: readonly TargetWrite[];
    readonly now: number;
    readonly read: { readonly at: number; readonly swept: boolean } | null;
    readonly applied: readonly DeliveryKey[];
  },
  {
    readonly changed: readonly {
      readonly target: string;
      readonly facts: readonly string[];
    }[];
    readonly conflicts: readonly string[];
    readonly bumped: number;
    readonly heldBodyBytes?: number;
  }
>("writeWorld", "change");

/** A delivery not yet applied, its body when one was kept. */
export interface UnappliedDelivery extends DeliveryKey {
  readonly event: string;
  readonly receivedAt: number;
  /** The body; null for a departure or a delivery admitted by id alone. */
  readonly body: string | null;
  /** Admitted by id alone, past the partition's body budget. */
  readonly reread: boolean;
  /** A departure: the tracker issue left every served queue. */
  readonly departure: boolean;
  readonly issue: string | null;
  readonly hint: GitHubReadHint | null;
}

/** At most `limit` deliveries of the partition not yet applied, oldest first. */
export const readUnapplied = operation<
  { readonly limit: number },
  UnappliedDelivery[]
>("readUnapplied", "read");

/** Marks the pull requests whose head is `head` to be read; `marked` lists them. */
export const markByHead = operation<
  { readonly head: string; readonly now: number },
  { readonly marked: readonly string[] }
>("markByHead", "change");

/** Pulls with this held head, for a delivery naming only a commit. */
export const pullsByHead = operation<
  { readonly head: string },
  { readonly targets: readonly string[] }
>("pullsByHead", "read");

/**
 * Takes the earliest marked target due by `now` whose minute has a read
 * left: clears its mark and counts the read. A due target whose minute
 * has none left stays marked for a later one. Null when no due target has
 * a read left.
 */
export const takeDueRead = operation<
  { readonly now: number; readonly recoverAt?: number },
  { readonly target: string; readonly kind: TargetKind } | null
>("takeDueRead", "change");

/**
 * Clears a completed mark, postpones a timed-out read by its next backoff,
 * or defers a rate-limited one to the system's reset time, preserving a
 * newer mark.
 */
export const completeDueRead = operation<
  {
    readonly target: string;
    readonly recoverAt: number;
    readonly retryFrom?: number;
    /** Apply a rate-limit backoff even if a delivery marked this claim. */
    readonly rateLimited?: boolean;
    /** A `rate-limited` read's reset time, which it is next due at. */
    readonly notBefore?: number;
  },
  { readonly completed: boolean }
>("completeDueRead", "change");

/** The reason a pull request is held in part, or false after a complete read. */
/** Whether the last complete forge listing held a possibly active drive ledger. */
export const DRIVE_ACTIVITY = "driveLedgerMayBeActive";
export const DRIVE_ACTIVITY_ALL_AUTHORS = "driveLedgerAllAuthors";
/** The newest conversation observation the drive activity assessment covers. */
export const DRIVE_ACTIVITY_OBSERVED = "driveLedgerActivityObserved";

export const PULL_READ_INCOMPLETE = "pullReadIncomplete";

/** One target as the re-validation and the sweep list it. */
export interface ListedTarget {
  readonly target: string;
  readonly kind: TargetKind;
  readonly open: boolean;
  /** Open, with the `drive` label or a host's drive reported since `activeSince`. */
  readonly active: boolean;
}

/** At most `limit` targets of `kind` after `after`, by name; open ones only when `openOnly`. */
export const listTargets = operation<
  {
    readonly kind: TargetKind;
    readonly after: string;
    readonly limit: number;
    readonly openOnly: boolean;
    readonly activeSince: number;
    /** True for active targets, false for the sweep of inactive and held targets. */
    readonly activeOnly?: boolean;
  },
  ListedTarget[]
>("listTargets", "read");

/**
 * Records that hosts reported a drive for each of `targets` at `at`; a
 * pull request the partition does not hold yet is added, open, so the
 * re-validation reads it.
 */
export const noteDriveReports = operation<
  { readonly targets: readonly string[]; readonly at: number },
  { readonly noted: number }
>("noteDriveReports", "change");

/** Clears activity from the preceding snapshots once a repo's live drives are known. */
export const clearDriveReports = operation<
  { readonly before: number },
  { readonly cleared: number }
>("clearDriveReports", "change");

/** Where a listing of drive reports stopped: the last report's time and row. */
export interface ReportCursor {
  readonly at: number;
  readonly row: number;
}

/**
 * At most `limit` of the drives a host reported since `since`, from its
 * report records, oldest first, after `after`; `next` is where the
 * following page starts, null on the last.
 */
export const readDriveReports = operation<
  {
    readonly since: number;
    readonly after: ReportCursor | null;
    readonly limit: number;
  },
  {
    readonly drives: readonly {
      readonly repository: string;
      readonly pull: number;
      readonly at: number;
      readonly generation: number;
      readonly active: boolean;
    }[];
    readonly next: ReportCursor | null;
  }
>("readDriveReports", "read");

/**
 * Departs the tracker issues of team `scope` the sweep did not read since
 * `before`, keeping a tombstone against late deliveries. Issues reached
 * by a concurrent write or owed a read stay; `removed` names the departures,
 * each of which bumps its issue's version with `state` (`bumped` counts them).
 */
export const removeUnswept = operation<
  {
    readonly scope: string;
    readonly before: number;
    /** When the departures commit, which their bumps are stamped with. */
    readonly now: number;
  },
  { readonly removed: readonly string[]; readonly bumped: number }
>("removeUnswept", "change");

/** One fact of the copy. */
export interface HeldFact {
  readonly value: JsonValue | null;
  readonly version: number;
  readonly copiedAt: number;
  readonly confirmedAt: number | null;
}

/** One target of the copy, as `read` answers it. */
export interface HeldTarget {
  readonly target: string;
  readonly kind: TargetKind;
  /** The current team key for a Linear issue, when known. */
  readonly scope?: string;
  /** Whether review threads are actively followed. */
  readonly active?: boolean;
  /** Current issue targets in a Linear queue. */
  readonly issues?: readonly string[];
  /** The bounded queue member list has more rows than this response includes. */
  readonly issuesIncomplete?: true;
  readonly open: boolean;
  readonly departed: boolean;
  readonly copiedAt: number;
  /** When an authoritative read last confirmed it; null when none has. */
  readonly confirmedAt: number | null;
  /**
   * When it waits for a background read, from a pending mark, a claim or a
   * deferral; absent when none is scheduled.
   */
  readonly readDueAt?: number;
  readonly facts: Readonly<Record<string, HeldFact>>;
}

/** The held copy of each of `targets` the partition holds. */
export const readWorldTargets = operation<
  { readonly targets: readonly string[]; readonly activeSince?: number },
  HeldTarget[]
>("readWorldTargets", "read");

/** Takes one of `cap` counts of `key` in the window starting `windowAt`. */
export const takeWorldRate = operation<
  { readonly key: string; readonly windowAt: number; readonly cap: number },
  { readonly taken: boolean }
>("takeWorldRate", "change");

/** The target that holds the teams the hub's Linear application sees. */
export const LINEAR_TEAMS_TARGET = "linear-teams";

/** The target that confirms a complete inventory of a team's queue rows. */
export const rowsTarget = (team: string) => `rows:${team}`;

/** The fact a Linear issue's queue row is kept under: the node, or null while the issue is not open. */
export const ROW_FACT = "row";

/** The fact on a team's rows target saying since when its rows lag a change too many rows carry to mark each (`markRowDependents`); the next complete rows inventory reads them. */
export const ROWS_STALE = "rowsStale";

/**
 * Clears the queue row of every issue of team `scope` whose row a rows
 * inventory begun at `before` did not read: one without a row, or whose row
 * no read confirmed since `before`, that no read is owed. The cleared row
 * keeps the newest version its issue was given, so it is current until a
 * newer delivery. `cleared` names those whose row was a node, each of which
 * bumps its issue's version with `state` (`bumped` counts them).
 */
export const clearUnseenRows = operation<
  { readonly scope: string; readonly before: number; readonly now: number },
  { readonly cleared: readonly string[]; readonly bumped: number }
>("clearUnseenRows", "change");

/**
 * Marks to be read each Linear issue whose queue row names one of
 * `embedded` (a related issue, its parent or its parent's parent, by key),
 * and each issue whose key is one of `issues`, all but `except`; `marked`
 * lists them. When more than `limit` would be marked (an epic with many
 * children), none is: `over` names their teams, whose rows the next rows
 * inventory reads instead.
 */
export const markRowDependents = operation<
  {
    readonly embedded: readonly string[];
    readonly issues: readonly string[];
    readonly except: string;
    readonly now: number;
    readonly limit: number;
  },
  { readonly marked: readonly string[]; readonly over: readonly string[] }
>("markRowDependents", "change");

/** What `readQueueRows` answers of one team's queue. */
export interface QueueRows {
  /** The rows of the open issues assigned to one of the assignees, in one of the states; at most `limit` plus one. */
  readonly rows: readonly JsonValue[];
  /**
   * Whether an issue of the team is owed a read or holds a delivery newer
   * than its row: the copy is behind the tracker there.
   */
  readonly behind: boolean;
}

/**
 * Of the Linear issue keys `keys` (at most 500), those an issue of the
 * directory holds, not departed, under that key, and those of them owed a
 * read or holding a delivery newer than their row.
 */
export const readEmbeddedIssues = operation<
  { readonly keys: readonly string[] },
  { readonly held: readonly string[]; readonly owed: readonly string[] }
>("readEmbeddedIssues", "read");

/** One Linear issue target matched by its human identifier (`ENG-42`). */
export interface MatchedLinearTarget {
  readonly identifier: string;
  readonly target: HeldTarget;
}

/**
 * Reads the held `world_targets` + `issue`/`row` facts of the directory's
 * Linear issues matching `keys` (at most 500 human identifiers like `ENG-42`).
 */
export const readLinearTargetsByKeys = operation<
  { readonly keys: readonly string[] },
  readonly MatchedLinearTarget[]
>("readLinearTargetsByKeys", "read");

/**
 * The queue rows of team `scope` whose assignee is one of `assignees` (user
 * ids) and whose state is one of `states` (names), with what says whether
 * the copy is behind.
 */
export const readQueueRows = operation<
  {
    readonly scope: string;
    readonly assignees: readonly string[];
    readonly states: readonly string[];
    readonly limit: number;
  },
  QueueRows
>("readQueueRows", "read");
