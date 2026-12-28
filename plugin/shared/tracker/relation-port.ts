/** The native closure fact used by a pickup dependency. */
export type DependencyState = "open" | "closed";

/** The relations an issue can be given to another. */
export const RELATION_TYPES = ["blocks", "related", "duplicate"] as const;

export type RelationType = (typeof RELATION_TYPES)[number];

/** The relations `unrelate` can remove. */
export const UNRELATE_TYPES = ["blocks"] as const;

export type UnrelateType = (typeof UNRELATE_TYPES)[number];

/**
 * One relation of an issue, seen from that issue: `blocks` it blocks
 * `issue`, `blocked_by` `issue` blocks it; `duplicate` it is a duplicate of
 * `issue`, `duplicated_by` `issue` is a duplicate of it; `related` links the
 * two in either direction.
 */
export interface IssueRelation {
  type: RelationType | "blocked_by" | "duplicated_by";
  /** The other issue's key. */
  issue: string;
}

/**
 * Whether an adapter can prove two issues share their reader audience, so
 * metadata read from one may be written into a persistent record on the other
 * without crossing a visibility boundary.
 */
export interface TrackerVisibility {
  /**
   * True only when every reader who can see `issue` can also see `other`.
   * Absent, or returning `false`, means shared visibility is unverified and
   * callers must persist only `other`'s key.
   */
  sharesVisibility?(issue: string, other: string): boolean;
}

/** What `migrateRelations` found and did; with `dryRun`, what it would do. */
export interface RelationMigration {
  dryRun: boolean;
  /** Issues whose comments were read. */
  scanned: number;
  /** With `dryRun`: the content-creating writes a real run would send. */
  writes?: number;
  /** With `dryRun`: how long the pacing between those writes takes, in milliseconds. */
  expectedDurationMs?: number;
  /**
   * Set when GitHub refused a call for a rate limit; the run stopped instead
   * of sending more, and a later run resumes from where it stopped.
   */
  stopped?: {
    issue: string;
    related: string[];
    comment?: string;
    reason: string;
    /** When GitHub lets the credential send again, ISO 8601, or `null` when it named none. */
    retryAt: string | null;
  };
  /** Native links written, one per pair of issues. */
  links: Array<{ issue: string; related: string }>;
  /** Legacy markers whose link is native and whose supersession was recorded. */
  converted: Array<{ issue: string; related: string; comment: string }>;
  /** Comments whose link could not be written, and why; they are read as before and met again. */
  unresolved: Array<{ issue: string; related: string; why: string }>;
  /** Legacy markers whose supersession could not be recorded; their link is native. */
  unmarked: Array<{
    issue: string;
    related: string;
    comment: string;
    reason: string;
  }>;
  /**
   * Markers skipped because their author's write access is absent
   * (`no-write-access`) or could not be verified (`unverified`).
   */
  skipped: Array<{
    issue: string;
    related: string;
    comment: string;
    reason: "no-write-access" | "unverified";
  }>;
}
