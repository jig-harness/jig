/**
 * The release-tag duty's counted re-run of a release's failed checks
 * (design/hub-protocol/catalog-host-and-worker.md, `OP-HOST-16` item 7).
 *
 * A re-run is authorized one at a time: a person's `gates` answer to the
 * release decision, or a steward `rerun-checks` record the owner publisher
 * accepts. When an authorization is counted, the owner host pins the failed
 * run's `authorizedReruns` to the run's attempt observed at that moment
 * (`runAttempt`, `1` before any re-run), and each reservation's target names
 * that pin. The hub's rule is unchanged: it admits a reservation while
 * `runAttempt <= authorizedReruns`. With the pin at the observed attempt `N`,
 * the reservation at `N` is admitted (`N <= N`) and re-runs the run to
 * attempt `N + 1`; one at `N + 1` is refused (`N + 1 > N`,
 * `budget-exhausted`). So each authorization admits exactly one more re-run
 * of each failed run, whatever attempts the run already used: its first
 * failure, a cancelled check's retry, or the release workflow's own automatic
 * retries. A pin of `N + 1` would admit two, and `N - 1` none.
 *
 * The hub's rule alone admits any unreserved attempt up to the pin, and the
 * attempts before `N` ran in the release workflow, outside the hub's records.
 * The forge's re-run takes only the run, with no attempt precondition, so the
 * owner host reads the run before calling `effect.reserve` and refuses there
 * a re-run naming an attempt the run has moved past (`stale-attempt`): an
 * authorization at `N` reserves only the re-run at `N`. The attempt is the
 * hub's counting key, not a destination fence: should the run move between
 * that read and the send, the one admitted re-run re-runs the run's latest
 * failed jobs, or the forge refuses a run still in progress, and the pin and
 * the run's exclusivity still bound the hub to one re-run per authorization.
 *
 * The hub also refuses a second reservation of the same run and attempt,
 * by the same release or another release of the repository
 * (`exclusivity-held`) and one from a stale owner generation
 * (`stale-generation`). A run with no counted authorization of its own
 * release gets no reservation (`not-authorized`): an authorization is
 * counted for one release and admits no other release's re-run. The release station's one re-run per
 * release holds because the release decision offers `gates` only once.
 */

/** The task the hub offers for an untagged release. */
export const RELEASE_TASK = "duty.release-tag";

/** The effect one admitted re-run sends. */
export const RERUN_EFFECT = "forge.rerun-checks";

export const RERUN_REFUSALS = [
  "not-offered",
  "not-authorized",
  "not-admitted",
  "stale-generation",
  "budget-exhausted",
  "exclusivity-held",
  "stale-attempt",
] as const;
export type RerunRefusal = (typeof RERUN_REFUSALS)[number];

/** What the source says of a release: its task and state. */
export interface ReleaseFacts {
  task: string;
  state: string;
}

/** The owner host's reservation of a re-run of one failed run's failed jobs. */
export interface RerunRequest {
  runId: number;
  /** The run's observed attempt: `1` before any re-run. */
  runAttempt: number;
  ownerGeneration: number;
}

/** The hub's view of one request: the release, the run's pin, the target's owner generation and what it already holds. */
export interface RerunView {
  release: ReleaseFacts | undefined;
  /** The run's `authorizedReruns`, pinned by its latest counted authorization; absent when none was counted. */
  authorizedReruns: number | undefined;
  /** The run's attempt the owner host reads before reserving: the latest the source showed. */
  currentAttempt: number;
  ownerGeneration: number;
  /** Whether a reservation for this run and attempt, by any release of the repository, is already held or sent. */
  held: boolean;
  /** Why the hub cannot admit any effect for this work now (grant, pause, hold, decision, outage). */
  blocked: readonly string[];
}

export interface RerunFaults {
  ignoreOwnerGeneration?: boolean;
  ignoreRerunBudget?: boolean;
  ignoreRunExclusivity?: boolean;
  ignoreRunAttempt?: boolean;
}

/**
 * The `authorizedReruns` an authorization counted while the run is at
 * `observedAttempt` pins: the observed attempt itself, so the hub's
 * `runAttempt <= authorizedReruns` admits the reservation at that attempt
 * and refuses the next.
 */
export function pinnedReruns(observedAttempt: number): number {
  return observedAttempt;
}

/** Why the owner host refuses `request` before reserving or the hub refuses its reservation; `null` when the re-run is sent. */
export function rerunRefusal(
  request: RerunRequest,
  view: RerunView,
  faults: RerunFaults = {},
): RerunRefusal | null {
  const { release, authorizedReruns } = view;
  if (
    release === undefined ||
    release.task !== RELEASE_TASK ||
    release.state !== "ready"
  )
    return "not-offered";
  if (authorizedReruns === undefined) return "not-authorized";
  if (
    faults.ignoreRunAttempt !== true &&
    request.runAttempt < view.currentAttempt
  )
    return "stale-attempt";
  if (view.blocked.length > 0) return "not-admitted";
  if (
    faults.ignoreOwnerGeneration !== true &&
    request.ownerGeneration !== view.ownerGeneration
  )
    return "stale-generation";
  if (
    faults.ignoreRerunBudget !== true &&
    request.runAttempt > authorizedReruns
  )
    return "budget-exhausted";
  if (faults.ignoreRunExclusivity !== true && view.held)
    return "exclusivity-held";
  return null;
}

/**
 * A run's identity across its repository (`target`), whichever release
 * reserves it: the run's attempt and its exclusivity are kept under it, as
 * `(repo, runId, runAttempt)`.
 */
export function runOf(target: string, runId: number): string {
  return `${target}/run-${runId}`;
}

/**
 * One release's authorization of one of its runs, the key the run's pin is
 * kept under: an authorization is counted for one release (its `gates`
 * answer or steward record) and admits no other release's re-run.
 */
export function authorizationOf(work: string, runId: number): string {
  return `${work}/run-${runId}`;
}

/** A re-run's identity: the release's work it is attributed to, the run and the attempt it re-runs. */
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
