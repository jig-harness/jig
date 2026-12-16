/**
 * A wait, as the study counts it: one stretch during which a piece of work
 * (a pull request or an item) waited on something, from when it began to
 * when it ended, or still open when the rows end. Needs (`needs.ts`) and
 * ready pull requests (`ready.ts`) both become episodes, so every measure
 * and the replay read one shape.
 */

/**
 * Whose move an episode waits on: `review`, a person deciding on, answering,
 * approving or merging work; `operations`, a person keeping the host running
 * (an account, a quota, storage), never counted as review; `self-clearing`,
 * nobody (a delegated merge clears it without a person).
 */
export type Family = "review" | "operations" | "self-clearing";

/** How an episode ended. */
export type ClosedBy =
  | "person"
  | "facts"
  | "tick"
  | "steward"
  | "unrecorded"
  | "merged"
  | "delegated merge"
  | "closed"
  | "lost readiness";

/** Why a ready pull request stopped being ready before anyone merged it. */
export type LostCause = "conflict" | "head moved" | "re-armed" | "other";

export interface Episode {
  source: "need" | "ready";
  repo: string;
  target: string;
  /** A need's cause, or a ready pull request's lane (`merge-now`, `approve-first`, `lane unrecorded`). */
  cause: string;
  family: Family;
  openMs: number;
  /** `null`: no end observed before the rows end. */
  closeMs: number | null;
  closedBy: ClosedBy | null;
  /**
   * The earliest the wait may have begun. It is `openMs` when the rows show
   * the start; earlier when the wait first shows just after a stretch the
   * rows do not cover (it may have begun anywhere in that stretch); `null`
   * when nothing in the rows bounds it, as for a need already open when need
   * rows began, or a merge whose pull request no row showed ready.
   */
  earliestOpenMs: number | null;
  /** The wait ended at or before `closeMs`, not exactly then: a merge seen only when its follow-up started, readiness lost when its re-drive started. */
  closeBounded: boolean;
  /** Closes and reopens of the same need close enough together to read as one wait. */
  reopens: number;
  lostCause?: LostCause;
  /** For lost readiness: how long the re-drive that followed ran. */
  redriveMs?: number;
  /** A merge no row showed waiting: only its end is seen, so it counts in the queue's upper bound only. */
  unseen?: true;
  /** A ready pull request with no end seen and nothing to say it still waits (a merge with no follow-up and no forge fact leaves no row): it counts in the upper bound only. */
  endUnseen?: true;
}

/** An interval of time, `[fromMs, toMs)`. */
export interface Interval {
  fromMs: number;
  toMs: number;
}

/** Whether the rows show `episode` waiting, so the observed queue counts it. */
export function shown(episode: Episode): boolean {
  return episode.unseen !== true && episode.endUnseen !== true;
}

/** How much of `episode` falls inside `window`. */
export function overlapMs(episode: Episode, window: Interval): number {
  const start = Math.max(episode.openMs, window.fromMs);
  const end = Math.min(episode.closeMs ?? window.toMs, window.toMs);
  return Math.max(0, end - start);
}

/** Whether `episode` is open at `ms`. */
export function openAt(episode: Episode, ms: number): boolean {
  return (
    episode.openMs <= ms && (episode.closeMs === null || episode.closeMs > ms)
  );
}

/** The work an episode is about, as one name across repositories. */
export function workKey(episode: Pick<Episode, "repo" | "target">): string {
  return `${episode.repo} ${episode.target}`;
}

/** The value at fraction `q` (0..1) of `values` in order, nearest rank; `null` when there are none. */
export function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(q * sorted.length) - 1),
  );
  return sorted[rank] ?? null;
}
