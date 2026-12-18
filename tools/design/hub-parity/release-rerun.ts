/**
 * The release-tag duty's counted re-run of a release's failed checks
 * (design/hub-protocol/catalog-host-and-worker.md, `OP-HOST-16` item 7): the
 * owner host reserves one `forge.write` `rerun-checks` per failed run of the
 * releasing commit under the duty's owner lease, its target naming the run
 * (`runId`), the run's observed attempt (`runAttempt`, `1` before any
 * re-run) and the release policy's `authorizedReruns`. The hub admits it
 * while `runAttempt <= authorizedReruns`, refuses one past it
 * (`budget-exhausted`), a second reservation for the same run and attempt
 * (`exclusivity-held`) and one from a stale owner generation
 * (`stale-generation`). The release station's one re-run per release is the
 * policy itself: `authorizedReruns` is the repository's
 * `changelog.release.rerun_failed_gates`, `1` by default, and `0` offers no
 * re-run at all.
 */

/** The task the hub offers for an untagged release. */
export const RELEASE_TASK = "duty.release-tag";

/** The effect one admitted re-run sends. */
export const RERUN_EFFECT = "forge.rerun-checks";

/** The release policy's re-runs of each failed run when the repository sets none. */
export const DEFAULT_AUTHORIZED_RERUNS = 1;

export const RERUN_REFUSALS = [
  "not-offered",
  "not-admitted",
  "stale-generation",
  "budget-exhausted",
  "exclusivity-held",
] as const;
export type RerunRefusal = (typeof RERUN_REFUSALS)[number];

/** What the source says of a release: its task, state and release policy. */
export interface ReleaseFacts {
  task: string;
  state: string;
  /** The release policy's re-runs of each failed run (`changelog.release.rerun_failed_gates`); `0` offers none. */
  authorizedReruns?: number;
}

/** The owner host's reservation of a re-run of one failed run's failed jobs. */
export interface RerunRequest {
  runId: number;
  /** The run's observed attempt: `1` before any re-run. */
  runAttempt: number;
  ownerGeneration: number;
}

/** The hub's view of one request: the release, the target's owner generation and what it already holds. */
export interface RerunView {
  release: ReleaseFacts | undefined;
  ownerGeneration: number;
  /** Whether a reservation for this run and attempt is already held or sent. */
  held: boolean;
  /** Why the hub cannot admit any effect for this work now (grant, pause, hold, decision, outage). */
  blocked: readonly string[];
}

export interface RerunFaults {
  ignoreOwnerGeneration?: boolean;
  ignoreRerunBudget?: boolean;
  ignoreRunExclusivity?: boolean;
}

/** The `authorizedReruns` the owner host's target names: the release policy, its default when unset. */
export function authorizedReruns(release: ReleaseFacts): number {
  return release.authorizedReruns ?? DEFAULT_AUTHORIZED_RERUNS;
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
    release.state !== "ready" ||
    authorizedReruns(release) === 0
  )
    return "not-offered";
  if (view.blocked.length > 0) return "not-admitted";
  if (
    faults.ignoreOwnerGeneration !== true &&
    request.ownerGeneration !== view.ownerGeneration
  )
    return "stale-generation";
  if (
    faults.ignoreRerunBudget !== true &&
    request.runAttempt > authorizedReruns(release)
  )
    return "budget-exhausted";
  if (faults.ignoreRunExclusivity !== true && view.held)
    return "exclusivity-held";
  return null;
}

/** A re-run's identity: the release's work, the run and the attempt it re-runs. */
export function rerunKey(
  work: string,
  runId: number,
  runAttempt: number,
): string {
  return `${RERUN_EFFECT}:${work}/run-${runId}@${runAttempt}`;
}

/** A refused request as an assertion and a receipt names it. */
export function refusalKey(key: string, reason: RerunRefusal): string {
  return `${key}!${reason}`;
}
