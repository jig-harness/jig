/**
 * The release-tag duty's counted re-run of a release's failed checks
 * (design/hub-protocol/catalog.md, the release gates row): the owner host
 * reserves `forge.write` `rerun-checks` under the duty's owner lease. The
 * hub keeps the release station's flaky-check tolerance: the first counted
 * authorization admits one re-run of the release's failed checks, and
 * `changelog.release.rerun_failed_gates: 0` admits none. A repeat, a re-run
 * past the count and one from a stale owner generation are refused, each
 * under the `effect.reserve` / `effect.consume` code it names.
 */

/** The task the hub offers for an untagged release. */
export const RELEASE_TASK = "duty.release-tag";

/** The effect one admitted re-run sends. */
export const RERUN_EFFECT = "forge.rerun-checks";

/** How many re-runs one release may have: the station's one-shot claim per release. */
export const RERUNS_PER_RELEASE = 1;

export const RERUN_REFUSALS = [
  "not-offered",
  "not-admitted",
  "stale-generation",
  "budget-exhausted",
  "already-consumed",
] as const;
export type RerunRefusal = (typeof RERUN_REFUSALS)[number];

/** What the source says of a release: its task, state and counted authorizations. */
export interface ReleaseFacts {
  task: string;
  state: string;
  attempt?: number;
  /** Counted authorizations the source shows: each a person's or the steward's guarded approval. */
  authorized?: number;
  /** The repository's `changelog.release.rerun_failed_gates`; the station reads only whether it is `0`, which admits no re-run. */
  rerunFailedGates?: number;
}

/** The owner host's request to re-run the release's failed checks under one authorization. */
export interface RerunRequest {
  attempt: number;
  ownerGeneration: number;
}

/** The hub's view of one request: the release, the target's owner generation and what it already sent. */
export interface RerunView {
  release: ReleaseFacts | undefined;
  ownerGeneration: number;
  consumed: boolean;
  /** Why the hub cannot admit any effect for this work now (grant, pause, outage). */
  blocked: readonly string[];
}

export interface RerunFaults {
  ignoreOwnerGeneration?: boolean;
  ignoreRerunCount?: boolean;
}

/** How many re-runs the release is authorized for: its counted authorizations, at most one per release, none when the repository disables re-runs. */
export function authorizedReruns(release: ReleaseFacts): number {
  if (release.rerunFailedGates === 0) return 0;
  return Math.max(0, Math.min(release.authorized ?? 0, RERUNS_PER_RELEASE));
}

/** Whether a release-tag duty attempt lies past the authorized re-run count, so the hub offers no re-run for it. */
export function pastCount(release: ReleaseFacts, faults: RerunFaults): boolean {
  return (
    release.task === RELEASE_TASK &&
    faults.ignoreRerunCount !== true &&
    (release.attempt ?? 1) > authorizedReruns(release)
  );
}

/** Why the hub refuses `request`, or `null` when it admits the re-run. */
export function rerunRefusal(
  request: RerunRequest,
  view: RerunView,
  faults: RerunFaults = {},
): RerunRefusal | null {
  const { release } = view;
  if (
    release === undefined ||
    release.task !== RELEASE_TASK ||
    release.state !== "ready"
  )
    return "not-offered";
  if (view.blocked.length > 0) return "not-admitted";
  if (
    faults.ignoreOwnerGeneration !== true &&
    request.ownerGeneration !== view.ownerGeneration
  )
    return "stale-generation";
  if (
    faults.ignoreRerunCount !== true &&
    request.attempt > authorizedReruns(release)
  )
    return "budget-exhausted";
  return view.consumed ? "already-consumed" : null;
}

/** A re-run's identity: the release's work and the authorization it consumes. */
export function rerunKey(work: string, attempt: number): string {
  return `${RERUN_EFFECT}:${work}@${attempt}`;
}

/** A refused request as an assertion and a receipt names it. */
export function refusalKey(key: string, reason: RerunRefusal): string {
  return `${key}!${reason}`;
}
