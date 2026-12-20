/**
 * Mechanical predicates shared by the CI-hold transition and its tests. The
 * hold label and the required check names are the repository's
 * (`shared/drive/ci-policy.ts`); every predicate takes them as arguments.
 */

import type { CommitStatus } from "../../../../../../plugin/shared/ci-status.ts";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import { isGitSha } from "../../../../../../plugin/shared/drive/cli.ts";
import { parseMs } from "../../../../../../plugin/shared/time.ts";

export interface LabelTransition {
  id: string;
  event: "labeled" | "unlabeled";
  actor: string;
  createdAt: string;
}

export interface PrSnapshot {
  state: "OPEN" | "CLOSED" | "MERGED";
  head: string;
  held: boolean;
}

/** A label mutation may proceed only while the open pull request still has this head and the live hold is as expected. */
export const mayMutateHold = (
  live: PrSnapshot,
  head: string,
  held: boolean,
): boolean => live.state === "OPEN" && live.head === head && live.held === held;

export interface CheckRunLite {
  id: number;
  name: string;
  headSha: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  /** When the run completed; `null` while it runs or when the payload omits it. */
  completedAt?: string | null;
  /** How many annotations the run carries; `null` when the payload omits the count. */
  annotationsCount?: number | null;
  /** The GitHub App that published the run; `null` when the payload omits it. */
  appId: number | null;
  /** The check suite of the workflow run behind it, when it names one. */
  suiteId?: number | null;
}

/** A legacy commit status on the head: the latest state per context. */
export interface StatusLite {
  context: string;
  state: string;
  /**
   * The GitHub App that published this status record, read only when a
   * pinned requirement needs it; `null` when it is not an app's or could not
   * be established. Absent (a combined-status entry, which names no
   * publisher), the status meets no pinned requirement.
   */
  appId?: number | null;
}

/**
 * Evidence beyond the head's check runs. `apps` pins a required check to the
 * GitHub Apps that must publish it, as branch protection and rulesets can: a
 * same-named result from another app does not satisfy a pin, and a check
 * pinned to several apps needs a passing result from each. `statuses` lets a
 * required context be met by a legacy commit status, as GitHub allows, and a
 * pinned one only by that app's own newest status; statuses are read only
 * without an unlabel floor or watermark, because a status carries no run id
 * to prove it ran after the hold was released.
 */
export interface RequiredEvidence {
  apps?: ReadonlyMap<string, readonly number[]>;
  statuses?: readonly StatusLite[];
}

/**
 * `held` is whether `holdLabel` is present; always `false` for a repository
 * without a hold label.
 */
export function parsePrSnapshot(
  raw: unknown,
  holdLabel: string | null,
): PrSnapshot | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return null;
  const value = raw as Record<string, unknown>;
  if (
    value.state !== "OPEN" &&
    value.state !== "CLOSED" &&
    value.state !== "MERGED"
  )
    return null;
  if (typeof value.headRefOid !== "string" || !isGitSha(value.headRefOid))
    return null;
  if (!Array.isArray(value.labels)) return null;
  let held = false;
  for (const entry of value.labels) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      return null;
    const label = entry as Record<string, unknown>;
    if (typeof label.name !== "string" || label.name === "") return null;
    if (holdLabel !== null && label.name === holdLabel) held = true;
  }
  return { state: value.state, head: value.headRefOid, held };
}

export function ciHoldTransitions(
  raw: unknown,
  holdLabel: string,
): LabelTransition[] | null {
  if (!Array.isArray(raw)) return null;
  const transitions: LabelTransition[] = [];
  for (const value of raw) {
    // Not even a proper object — could be a null/primitive/array element
    // GitHub's API is not documented to emit, but a malformed entry here means
    // this function cannot tell whether it WAS a ci:hold event: an older
    // `continue` skipped it, which could expose a stale event as "latest" and
    // let `release()` remove a label that now belongs to another actor. Every
    // other unrecognized shape below this line already fails the whole read
    // closed once it's known to be a ci:hold event; this is the one case that
    // precedes even knowing that much, so it must fail closed too rather than
    // assume irrelevance.
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return null;
    const event = value as Record<string, unknown>;
    const kind = event.event;
    if (kind !== "labeled" && kind !== "unlabeled") continue;
    if (
      typeof event.label !== "object" ||
      event.label === null ||
      Array.isArray(event.label)
    )
      return null;
    const label = event.label as Record<string, unknown>;
    if (typeof label.name !== "string") return null;
    if (label.name !== holdLabel) continue;
    if (
      typeof event.actor !== "object" ||
      event.actor === null ||
      Array.isArray(event.actor)
    )
      return null;
    const actor = event.actor as Record<string, unknown>;
    // REST timeline ids are JSON numbers and can exceed JavaScript's safe
    // integer range. Require the opaque node id so ownership cannot alias
    // through numeric rounding. A malformed matching event fails the whole
    // read closed: skipping it would expose an older event as "latest" and
    // could authorize removal of a newer label transition.
    if (
      typeof event.node_id !== "string" ||
      event.node_id === "" ||
      typeof actor.login !== "string" ||
      actor.login === "" ||
      typeof event.created_at !== "string" ||
      !Number.isFinite(parseMs(event.created_at))
    )
      return null;
    const id = event.node_id;
    const login = actor.login;
    const createdAt = event.created_at;
    transitions.push({ id, event: kind, actor: login, createdAt });
  }
  return transitions;
}

export function newestCiHoldTransition(
  raw: unknown,
  holdLabel: string,
): LabelTransition | null {
  const transitions = ciHoldTransitions(raw, holdLabel);
  return transitions?.at(-1) ?? null;
}

/** Compare-and-set guard for removing a label this drive added. */
export function ownsHeldTransition(
  persisted: {
    phase: string;
    eventId?: string;
  } | null,
  latest: LabelTransition | null,
): boolean {
  return (
    persisted?.phase === "held" &&
    latest?.event === "labeled" &&
    latest.id === persisted.eventId
  );
}

/**
 * GitHub mutations can time out after taking effect. The post-write timeline
 * and label snapshot are authoritative; the command exit is diagnostic only.
 */
export function mutationProven(
  _commandExit: number,
  transition: LabelTransition | null,
  liveMatches: boolean,
): transition is LabelTransition {
  return transition !== null && liveMatches;
}

/** A check run's `check_suite` field reduced to its id, when it names one. */
export function suiteIdOf(checkSuite: unknown): number | null {
  const id = (checkSuite as { id?: unknown } | null | undefined)?.id;
  return typeof id === "number" ? id : null;
}

/** When a check run completed and its annotation count; either is `null` when it does not read. */
function detailsOf(
  run: Record<string, unknown>,
): Pick<CheckRunLite, "completedAt" | "annotationsCount"> {
  const completed = run.completed_at;
  const output = run.output;
  const count =
    typeof output === "object" && output !== null && !Array.isArray(output)
      ? (output as Record<string, unknown>).annotations_count
      : undefined;
  return {
    completedAt:
      typeof completed === "string" && Number.isFinite(parseMs(completed))
        ? completed
        : null,
    annotationsCount:
      typeof count === "number" && Number.isSafeInteger(count) && count >= 0
        ? count
        : null,
  };
}

export function parseCheckRuns(raw: unknown): CheckRunLite[] | null {
  const pages = Array.isArray(raw) ? raw : [raw];
  const result: CheckRunLite[] = [];
  for (const pageValue of pages) {
    if (
      typeof pageValue !== "object" ||
      pageValue === null ||
      Array.isArray(pageValue)
    )
      return null;
    const page = pageValue as Record<string, unknown>;
    if (!Array.isArray(page.check_runs)) return null;
    for (const value of page.check_runs) {
      if (typeof value !== "object" || value === null || Array.isArray(value))
        return null;
      const run = value as Record<string, unknown>;
      const id = run.id;
      const name = String(run.name ?? "");
      const headSha = String(run.head_sha ?? "");
      const status = String(run.status ?? "");
      const conclusion =
        run.conclusion === null ? null : String(run.conclusion ?? "");
      const startedAt =
        run.started_at === null || run.started_at === undefined
          ? null
          : String(run.started_at);
      const app = run.app;
      const appId =
        typeof app === "object" &&
        app !== null &&
        !Array.isArray(app) &&
        Number.isSafeInteger((app as Record<string, unknown>).id)
          ? ((app as Record<string, unknown>).id as number)
          : null;
      if (
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        id <= 0 ||
        name === "" ||
        !isGitSha(headSha) ||
        status === "" ||
        (conclusion !== null && conclusion === "") ||
        (startedAt !== null && !Number.isFinite(parseMs(startedAt)))
      )
        return null;
      result.push({
        id,
        name,
        headSha,
        status,
        conclusion,
        startedAt,
        ...detailsOf(run),
        appId,
        suiteId: suiteIdOf(run.check_suite),
      });
    }
  }
  return result;
}

function matchesCheck(
  run: CheckRunLite,
  name: string,
  head: string,
  appId: number | undefined,
): boolean {
  return (
    run.name === name &&
    run.headSha === head &&
    (appId === undefined || run.appId === appId)
  );
}

/**
 * The newest run for `name`+`head`, by id — selected BEFORE any freshness or
 * completion check, never after. An earlier version of every caller below
 * filtered to "completed, non-skipped, fresh" runs FIRST and picked the highest
 * id among THOSE, to stop an unrelated stale/irrelevant run from blocking on
 * its own account — but that same filter also silently prefers an older,
 * already-concluded run over a newer rerun of the identical check that is still
 * queued or in-progress, which is exactly backwards for a proof that is about
 * to certify success: the newest evidence is the only evidence that can still
 * change, so it is the only evidence worth trusting (an earlier filter-first
 * version got this backwards). The caller validates
 * freshness/completion/success on the run this returns; there is no fallback to
 * an older one if it fails those checks — waiting for the newest run to
 * actually resolve is the safe direction, not an unrelated inefficiency to
 * route around.
 */
function newestRunFor(
  runs: readonly CheckRunLite[],
  name: string,
  head: string,
  appId?: number,
): CheckRunLite | undefined {
  return runs
    .filter((run) => matchesCheck(run, name, head, appId))
    .sort((a, b) => a.id - b.id)
    .at(-1);
}

/**
 * Every required check has registered on this exact head and its newest run
 * reached a non-skipped terminal result. Failures count as complete unless
 * `requireSuccess`: the caller separately decides whether a red head may
 * continue through review. `after` is the server timestamp of the hold's
 * `unlabeled` event; it keeps an older held run from satisfying the final-CI
 * wait while GitHub is still scheduling the unlabel-triggered workflows. An
 * empty `required` list is vacuously complete: the caller relies on the
 * overall CI verdict.
 *
 * `protectionPasses` judges a run as GitHub's branch protection does: a
 * skipped run (a job an `if:` condition skipped) and a neutral one both
 * pass. Only a repository without a hold may pass it: under a hold, a skipped
 * run is the held synchronize run the hold suppressed, never evidence of
 * full CI, and the hold witness keeps requiring `success`.
 */
export function completedRequiredCi(
  runs: readonly CheckRunLite[],
  required: readonly string[],
  head: string,
  after?: string,
  requireSuccess = false,
  watermark = 0,
  strictAfter = false,
  protectionPasses = false,
  evidence: RequiredEvidence = {},
): boolean {
  if (!isGitSha(head)) return false;
  const floor = after === undefined ? null : parseMs(after);
  if (floor !== null && !Number.isFinite(floor)) return false;
  const met = (name: string, appId: number | undefined): boolean => {
    const newest = newestRunFor(runs, name, head, appId);
    if (newest === undefined && floor === null && watermark === 0) {
      // Status contexts are case-insensitive on GitHub; check-run names
      // are not, so only this fallback folds case.
      const status = evidence.statuses?.find(
        (s) =>
          s.context.toLowerCase() === name.toLowerCase() &&
          (appId === undefined || s.appId === appId),
      );
      if (status !== undefined) {
        if (status.state === "success") return true;
        if (status.state === "failure" || status.state === "error")
          return !requireSuccess;
        return false;
      }
    }
    if (
      newest === undefined ||
      newest.id <= watermark ||
      newest.status !== "completed" ||
      newest.conclusion === null ||
      (newest.conclusion === "skipped" && !protectionPasses) ||
      newest.startedAt === null
    )
      return false;
    if (floor !== null) {
      const started = parseMs(newest.startedAt);
      if (strictAfter ? started <= floor : started < floor) return false;
    }
    return (
      !requireSuccess ||
      newest.conclusion === "success" ||
      (protectionPasses &&
        (newest.conclusion === "skipped" || newest.conclusion === "neutral"))
    );
  };
  return required.every((name) =>
    pinsOf(name, evidence.apps).every((appId) => met(name, appId)),
  );
}

/** The apps a required check is pinned to; `[undefined]` for any app. */
function pinsOf(
  name: string,
  apps: ReadonlyMap<string, readonly number[]> | undefined,
): readonly (number | undefined)[] {
  const pins = apps?.get(name);
  return pins === undefined || pins.length === 0 ? [undefined] : pins;
}

/**
 * Required (check, app) pairs with no run on `head` from that app: only these
 * can be met by a commit status, so only these need statuses read.
 */
export function requirementsWithoutRun(
  runs: readonly CheckRunLite[],
  required: readonly string[],
  head: string,
  apps?: ReadonlyMap<string, readonly number[]>,
): { context: string; appId: number | undefined }[] {
  return required.flatMap((context) =>
    pinsOf(context, apps)
      .filter((appId) => newestRunFor(runs, context, head, appId) === undefined)
      .map((appId) => ({ context, appId })),
  );
}

/** The latest start among the required checks' newest runs on `head`. */
export function requiredCiStartedAt(
  runs: readonly CheckRunLite[],
  required: readonly string[],
  head: string,
  apps?: ReadonlyMap<string, readonly number[]>,
): string | null {
  let latest: string | null = null;
  for (const name of required)
    for (const appId of pinsOf(name, apps)) {
      const startedAt =
        newestRunFor(runs, name, head, appId)?.startedAt ?? null;
      if (
        startedAt !== null &&
        (latest === null || parseMs(startedAt) > parseMs(latest))
      )
        latest = startedAt;
    }
  return latest;
}

const isCompletedSkip = (run: CheckRunLite): boolean =>
  run.status === "completed" && run.conclusion === "skipped";

/**
 * Set aside, for each required check and publisher, the completed skips newer
 * than the newest run that is not one, when `judgeable` accepts that run.
 */
function setAsideSkips(
  runs: readonly CheckRunLite[],
  required: readonly string[],
  head: string,
  apps: ReadonlyMap<string, readonly number[]> | undefined,
  judgeable: (run: CheckRunLite) => boolean,
): readonly CheckRunLite[] {
  const setAside = new Set<number>();
  for (const name of required) {
    for (const appId of pinsOf(name, apps)) {
      const ofCheck = runs
        .filter((run) => matchesCheck(run, name, head, appId))
        .sort((a, b) => a.id - b.id);
      const judged = ofCheck.findLast((run) => !isCompletedSkip(run));
      if (judged === undefined || !judgeable(judged)) continue;
      for (const run of ofCheck)
        if (run.id > judged.id && isCompletedSkip(run)) setAside.add(run.id);
    }
  }
  return runs.filter((run) => !setAside.has(run.id));
}

/**
 * Evidence for a pull request that has never had the hold label. Ignore
 * trailing completed skips for each required check and publisher when an
 * earlier run can be judged. Keep skips after cancellation so recovery can
 * run, and keep all skips when there is no other run.
 */
export function pastCompletedSkips(
  runs: readonly CheckRunLite[],
  required: readonly string[],
  head: string,
  apps?: ReadonlyMap<string, readonly number[]>,
): readonly CheckRunLite[] {
  return setAsideSkips(
    runs,
    required,
    head,
    apps,
    (judged) => judged.conclusion !== "cancelled",
  );
}

/**
 * Evidence after a hold release. A repository whose CI mirrors results on
 * label events adds, for each label change, a newer completed skip of every
 * required check on the unchanged head. For each required check and
 * publisher, set aside the completed skips newer than a successful run that
 * started after the release (`after`, the unlabel's time; strictly after it
 * when `strictAfter`) and above the check-run `watermark`, so that run is
 * judged. Nothing is set aside behind a held run (started before the release
 * or at or below the watermark), a failed, cancelled or unconcluded run, or
 * when a queued or running run is the newest that is not a skip; a skip is
 * never itself read as success.
 *
 * The rule reads the runs' order and times, not the event that started them:
 * a check run names its suite but not the event and action behind it, a
 * workflow run of a label change reads `pull_request` as a push's does, and
 * an app other than Actions reports no event at all, so leaving out label
 * events' runs would rest on metadata the forge does not give.
 */
export function pastReleasedSkips(
  runs: readonly CheckRunLite[],
  required: readonly string[],
  head: string,
  after: string,
  watermark = 0,
  strictAfter = false,
  apps?: ReadonlyMap<string, readonly number[]>,
): readonly CheckRunLite[] {
  const floor = parseMs(after);
  if (!Number.isFinite(floor)) return runs;
  return setAsideSkips(runs, required, head, apps, (judged) => {
    if (
      judged.status !== "completed" ||
      judged.conclusion !== "success" ||
      judged.id <= watermark ||
      judged.startedAt === null
    )
      return false;
    const started = parseMs(judged.startedAt);
    return strictAfter ? started > floor : started >= floor;
  });
}

/**
 * Evidence required before adding or re-adding the hold: the PR-open run of
 * every required check has completed, or, after a release, the run the
 * unlabel triggered has. Before the hold is first added it looks past a
 * newer completed skip (`pastCompletedSkips`); after a release, only past a
 * skip that follows a successful run started after the release
 * (`pastReleasedSkips`).
 */
export function completedHoldPrecondition(
  runs: readonly CheckRunLite[],
  required: readonly string[],
  head: string,
  latest: LabelTransition | null,
  watermark = 0,
  strictAfter = false,
  apps?: ReadonlyMap<string, readonly number[]>,
): boolean {
  if (required.length === 0) return false;
  if (latest === null)
    return completedRequiredCi(
      pastCompletedSkips(runs, required, head, apps),
      required,
      head,
      undefined,
      false,
      0,
      false,
      false,
      apps === undefined ? {} : { apps },
    );
  if (latest.event !== "unlabeled") return false;
  return completedRequiredCi(
    pastReleasedSkips(
      runs,
      required,
      head,
      latest.createdAt,
      watermark,
      strictAfter,
      apps,
    ),
    required,
    head,
    latest.createdAt,
    false,
    watermark,
    strictAfter,
    false,
    apps === undefined ? {} : { apps },
  );
}

/** Check-run conclusions that end a run in failure: only a new run can pass the check. */
const FAILED_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
]);

/** The newest run of each pin of required check `name` that is not a completed skip. */
function newestJudgedRuns(
  nonSkips: readonly CheckRunLite[],
  name: string,
  head: string,
  apps: ReadonlyMap<string, readonly number[]> | undefined,
): (CheckRunLite | undefined)[] {
  return pinsOf(name, apps).map((appId) =>
    newestRunFor(nonSkips, name, head, appId),
  );
}

const stillRunning = (runs: readonly (CheckRunLite | undefined)[]): boolean =>
  runs.some((run) => run !== undefined && run.status !== "completed");

/**
 * Could a commit status show a required check failed? Only for a required
 * check none of whose newest runs is still queued or running: a status read
 * for any other check cannot change `requiredFailedOnHead`'s answer.
 */
export function statusCouldDecide(
  runs: readonly CheckRunLite[],
  required: readonly string[],
  head: string,
  apps?: ReadonlyMap<string, readonly number[]>,
): boolean {
  const nonSkips = runs.filter((run) => !isCompletedSkip(run));
  return required.some(
    (name) => !stillRunning(newestJudgedRuns(nonSkips, name, head, apps)),
  );
}

/**
 * Has a required check already failed on `head`? It has when, for a required
 * check (per pinned app), the newest run that is not a completed skip
 * completed with a failing conclusion, or when the newest commit status of a
 * required context reads `failure` or `error`, an aborted build's included:
 * nothing re-runs a status. A newer queued or running run of the same check
 * supersedes either. One failed check is enough, whatever the other required
 * checks show: the head can no longer pass, so a push replacing it may go
 * unheld and the new head runs full CI. A failure from before a release
 * counts too. A status's publisher is not read: a misread costs one unheld
 * push, where a missed failure deadlocks the hold. This evidence is only for
 * pushing unheld; it never meets the hold precondition.
 */
export function requiredFailedOnHead(
  runs: readonly CheckRunLite[],
  statuses: readonly CommitStatus[],
  required: readonly string[],
  head: string,
  apps?: ReadonlyMap<string, readonly number[]>,
): boolean {
  const nonSkips = runs.filter((run) => !isCompletedSkip(run));
  return required.some((name) => {
    const newest = newestJudgedRuns(nonSkips, name, head, apps);
    if (
      newest.some(
        (run) =>
          run?.status === "completed" &&
          FAILED_CONCLUSIONS.has(run.conclusion ?? ""),
      )
    )
      return true;
    return (
      !stillRunning(newest) &&
      statuses.some(
        (status) =>
          // Status contexts are case-insensitive on GitHub, as the status
          // fallback in `completedRequiredCi` folds them.
          status.context.toLowerCase() === name.toLowerCase() &&
          (status.state === "failure" || status.state === "error"),
      )
    );
  });
}

/**
 * Whether a `gh pr view --json mergeable` call says the pull request
 * conflicts with its base. `UNKNOWN`, which GitHub reports while it is still
 * computing, a failed call and an unreadable answer are not a conflict.
 */
export function reportsConflict(call: {
  code: number;
  stdout: string;
}): boolean {
  if (call.code !== 0) return false;
  try {
    const value = JSON.parse(call.stdout) as unknown;
    return (
      typeof value === "object" &&
      value !== null &&
      (value as Record<string, unknown>).mergeable === "CONFLICTING"
    );
  } catch (err) {
    swallow(err, "the mergeability answer is not JSON");
    return false;
  }
}

/**
 * Was the hold label on the pull request when a run was created? A re-run
 * replays that run's event, label and all, so it would meet the held-head check
 * again. A run created in the second of the label's removal is the release's
 * own. In the second of its application it counts as held, and so does a run
 * whose time cannot be read: leaving a run out only costs a pass a re-run.
 */
export function createdUnderHold(
  createdAt: string,
  transitions: readonly LabelTransition[],
): boolean {
  const created = parseMs(createdAt);
  if (!Number.isFinite(created)) return true;
  let held = false;
  for (const transition of transitions) {
    if (parseMs(transition.createdAt) > created) break;
    held = transition.event === "labeled";
  }
  return held;
}

export function checkRunWatermark(
  runs: readonly CheckRunLite[],
  head: string,
): number | null {
  if (!isGitSha(head)) return null;
  const onHead = runs.filter((run) => run.headSha === head);
  if (onHead.length === 0) return null;
  return Math.max(...onHead.map((run) => run.id));
}
