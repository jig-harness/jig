/**
 * Storage operations for the hub's source feed (`/feed`), per-partition
 * projections and viewer-grant auditing
 * ([design/control-plane.md § One view of every host](../../../design/control-plane.md#one-view-of-every-host)).
 */
import type { HostRepoProjection, RawReportRow } from "./feed-fold.ts";
import type { GrantChange, ViewerGrant } from "./feed-grants.ts";
import { operation } from "./storage.ts";

/** Active incarnation summary for one host partition. */
export interface ActiveIncarnation {
  readonly incarnation: string;
  readonly acknowledgement: number;
}

/** Syncs `settings.feed.grants` into `hub_viewer_grants` and audits every diff in `hub_enrollment_audit`. */
export const syncViewerGrants = operation<
  {
    readonly grants: readonly ViewerGrant[];
    readonly actor: string;
    readonly now: number;
  },
  { readonly changes: readonly GrantChange[] }
>("syncViewerGrants", "change");

/** Reads the currently persisted viewer grants from the directory partition. */
export const readViewerGrants = operation<
  Record<string, never>,
  readonly ViewerGrant[]
>("readViewerGrants", "read");

/** Reads the active (non-retired) incarnation and acknowledgement for one host partition. */
export const readActiveIncarnation = operation<
  Record<string, never>,
  ActiveIncarnation | null
>("readActiveIncarnation", "read");

/** Reads cached `hub_feed_projections` rows for one host partition (filtered to `repositories` when non-empty). */
export const readHostProjections = operation<
  { readonly repositories?: readonly string[] },
  readonly HostRepoProjection[]
>("readHostProjections", "read");

/**
 * Recomputes and stores `hub_feed_projections` from `hub_reports` for one
 * host partition's active incarnation, either for named `repositories` or
 * every repository present in `hub_reports`.
 */
export const rebuildHostProjections = operation<
  {
    readonly host: string;
    readonly incarnation: string;
    readonly repositories?: readonly string[];
    readonly now: number;
  },
  readonly HostRepoProjection[]
>("rebuildHostProjections", "change");

/** One raw report row with its repository, returned by `readHostChanges`. */
export interface HostChangeRow extends RawReportRow {
  readonly repository: string;
  readonly incarnation: string;
}

/** Reads `hub_reports` rows for one host partition newer than `afterRevision`. */
export const readHostChanges = operation<
  {
    readonly incarnation: string;
    readonly afterRevision: number;
    readonly limit: number;
  },
  readonly HostChangeRow[]
>("readHostChanges", "read");

/** One reported outcome row from a host partition. */
export interface HostOutcomeRow {
  readonly repository: string;
  readonly key: string;
  readonly revision: number;
  readonly reportedAt: number;
  readonly body: string;
}

/**
 * Reads reported `outcome` rows for one host partition in `[fromMs, toMs]`,
 * newest first. `repositories` narrows them before `limit` applies, so a
 * full answer means more rows may exist.
 */
export const readHostOutcomes = operation<
  {
    readonly fromMs: number;
    readonly toMs: number;
    readonly limit: number;
    readonly offset?: number;
    readonly repositories?: readonly string[];
  },
  readonly HostOutcomeRow[]
>("readHostOutcomes", "read");

/** One reported per-repository receipt row for a run id. */
export interface HostReceiptRow {
  readonly incarnation: string;
  readonly repository: string;
  readonly reportedAt: number;
  readonly body: string;
}

/** Reads reported `receipt` rows matching `runId` in one host partition. */
export const readHostReceipt = operation<
  { readonly runId: string },
  readonly HostReceiptRow[]
>("readHostReceipt", "read");

/** Reads thread-relevant report rows (`correspondence`, `launch`, `pickup-progress`, `outcome`, `drive-ledger`) for one `(host, incarnation, repository)`. */
export const readHostThreadRecords = operation<
  {
    readonly incarnation: string;
    readonly repository: string;
    readonly limit: number;
  },
  readonly RawReportRow[]
>("readHostThreadRecords", "read");
