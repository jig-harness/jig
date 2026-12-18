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
 * `forge.write`'s fresh source recheck binds the reservation to the run: the
 * owner host re-reads the run before sending and sends nothing for a
 * reservation naming an attempt the run has moved past (`stale-attempt`), so
 * an authorization at `N` sends only the re-run at `N`.
 *
 * The hub also refuses a second reservation of the same run and attempt
 * (`exclusivity-held`) and one from a stale owner generation
 * (`stale-generation`). A run with no counted authorization gets no
 * reservation (`not-authorized`). The release station's one re-run per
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
  /** The run's attempt the source shows now: the latest authorization's, or one past the latest sent re-run. */
  currentAttempt: number;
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
  ignoreSourceRecheck?: boolean;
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

/** Why the hub refuses `request`, or the owner host's fresh source recheck sends nothing for it; `null` when the re-run is sent. */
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
  if (
    faults.ignoreSourceRecheck !== true &&
    request.runAttempt < view.currentAttempt
  )
    return "stale-attempt";
  return null;
}

/** A run of a release's work, the key its pin is kept under. */
export function runOf(work: string, runId: number): string {
  return `${work}/run-${runId}`;
}

/** A re-run's identity: the release's work, the run and the attempt it re-runs. */
export function rerunKey(
  work: string,
  runId: number,
  runAttempt: number,
): string {
  return `${RERUN_EFFECT}:${runOf(work, runId)}@${runAttempt}`;
}

/** A refused request as an assertion and a receipt names it. */
export function refusalKey(key: string, reason: RerunRefusal): string {
  return `${key}!${reason}`;
}
