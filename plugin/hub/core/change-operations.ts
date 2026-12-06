/**
 * The storage operations of the change feed
 * ([design/control-plane.md § The change feed](../../../design/control-plane.md#the-change-feed)):
 * reading a partition's change log after a sequence number, and taking and
 * releasing one of a host's held calls. The bumps themselves are written
 * by the world view's own changes (`writeWorld`, `removeUnswept` and a
 * departure's admission), in the same transaction as the facts that moved.
 * The storage implementation (`plugin/hub/storage/change-log.ts`) holds
 * the statements behind each.
 */
import type { ChangeKind } from "./change-kinds.ts";
import { operation } from "./storage.ts";

/** Where a partition's change log stands: its last sequence number, and when the log began. */
export interface ChangeHead {
  /** The last sequence number given; the log's numbers run 1, 2, … with no gap. */
  readonly seq: number;
  /**
   * The log's random id, given by its first bump. A partition purged and
   * begun again, or rebuilt after a restore from the enrollment backup, has
   * another, so a cursor that names the old log is told apart.
   */
  readonly log: string;
  /** When this log began, epoch milliseconds. */
  readonly startedAt: number;
}

/** One bump: the target, its new version (the bump's sequence number) and the kinds that moved. */
export interface ChangeRow {
  readonly seq: number;
  readonly target: string;
  readonly kinds: readonly ChangeKind[];
  /** A tracker issue's team key when it was bumped; null for a pull request. */
  readonly scope: string | null;
  readonly at: number;
}

/**
 * The partition's head, then at most `limit` bumps after `after` in order,
 * only those of `targets` and of `scopes` when either is given, then the
 * oldest sequence number the log still keeps (null when it keeps none).
 * Read in that order, so every bump up to the head is among the rows a
 * filter lets through, and a bump trimmed before the rows were read shows
 * as a gap after `after`. The trimming job trims a log only from its
 * oldest bump on, so the oldest kept number is where every gap starts.
 */
export const readChanges = operation<
  {
    readonly after: number;
    readonly limit: number;
    readonly targets?: readonly string[];
    readonly scopes?: readonly string[];
  },
  {
    readonly head: ChangeHead | null;
    readonly changes: readonly ChangeRow[];
    readonly first: number | null;
  }
>("readChanges", "read");

/**
 * Takes one of the held calls of the host whose partition this is, for
 * `holder` until `until`, held by its `kind` of credential: taken only while
 * fewer than `cap` calls, and for a watch call fewer than `watchCap` watch
 * calls, are held past `now`. A held call that was never released stops
 * counting at its `until`. When it is not taken, `freeAt` names the earliest
 * time a live hold that fills the caps ends — the all-calls cap, and for a
 * watch call the watch cap — which is when the hub's next slot for this
 * call frees; `null` when no live hold names one.
 */
export const takeChangeHold = operation<
  {
    readonly holder: string;
    readonly kind: "host" | "watch";
    readonly now: number;
    readonly until: number;
    readonly cap: number;
    readonly watchCap: number;
  },
  { readonly taken: boolean; readonly freeAt: number | null }
>("takeChangeHold", "change");

/** Releases `holder`'s held call. */
export const releaseChangeHold = operation<
  { readonly holder: string },
  { readonly released: boolean }
>("releaseChangeHold", "change");
