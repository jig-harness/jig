// Scope: which sources of marked issues are bound to this Hub, as far as the
// binding checks answer within one evaluation's wait. A check that takes longer
// is kept for a later evaluation, so a source has one check at a time.
import type { HubClock } from "../core/clock.ts";
import {
  type SourceSubject,
  subjectKey,
} from "../core/source-bindings/subjects.ts";
import type { GithubRepository, ScopeAnswer } from "../intake/index.ts";
import {
  type IssueSource,
  isTrackerReadable,
  repositorySubject,
  teamRepositories,
  trackerBindingMatchesRepository,
  trackerSources,
  trackerSubject,
} from "./issue-offers.ts";
import type { PickupCandidate } from "./pickup-input.ts";

/** How long one evaluation waits for binding checks; the rest stay with a later one. */
export const BINDING_WAIT_MS = 5_000;
/** How long after its start a check is kept. A later one is stopped and asked
 * anew, so a check that never ends or an old answer holds no source. */
const KEEP_MS = 60_000;

interface BindingCheck {
  readonly startedAtMs: number;
  readonly stop: AbortController;
  readonly done: Promise<void>;
  answer?: ScopeAnswer;
}

export interface PickupBindings {
  readonly served: ReadonlySet<GithubRepository>;
  /** The teams bound here, each with the repositories confirmed for it. */
  readonly servedTeams: ReadonlyMap<string, ReadonlySet<string>>;
  /** A binding could not be verified now, or a tracker does not take the Hub's
   * token. */
  readonly unsure: boolean;
  /** A check still runs, and a later evaluation takes its answer. */
  readonly pending: boolean;
}

function startCheck(
  scope: IssueSource["scope"],
  subject: SourceSubject,
  startedAtMs: number,
  signal: AbortSignal,
): BindingCheck {
  const stop = new AbortController();
  const check: BindingCheck = {
    startedAtMs,
    stop,
    done: scope
      .check(subject, true, AbortSignal.any([signal, stop.signal]))
      .catch(
        (): ScopeAnswer => ({
          kind: "unavailable",
          cause: "binding-check-failed",
        }),
      )
      .then((answer) => {
        check.answer = answer;
      }),
  };
  return check;
}

/** Resolves when every check has ended, or after `waitMs`. */
async function endedWithin(
  checks: readonly BindingCheck[],
  waitMs: number,
): Promise<void> {
  const waited = Promise.withResolvers<void>();
  const timer = setTimeout(waited.resolve, waitMs);
  await Promise.race([
    Promise.all(checks.map(({ done }) => done)),
    waited.promise,
  ]);
  clearTimeout(timer);
}

/** The binding checks of one Hub's evaluations. */
export function createPickupBindings({
  source,
  clock,
  waitMs,
}: {
  readonly source: IssueSource;
  readonly clock: Pick<HubClock, "wallMs">;
  readonly waitMs: number;
}) {
  const { scope } = source;
  const trackers = trackerSources(source);
  const trackerFor = (teamId: string) =>
    trackers.find(({ teams }) => teams.some((team) => team.teamId === teamId));
  /** The checks whose answer no evaluation has taken yet, by subject. */
  const kept = new Map<string, BindingCheck>();

  function dropOld(nowMs: number): void {
    for (const [key, { startedAtMs, stop }] of kept) {
      const age = nowMs - startedAtMs;
      if (age >= 0 && age < KEEP_MS) continue;
      kept.delete(key);
      stop.abort();
    }
  }

  /** The answers that came in time, by subject. Each one is used once. */
  async function ask(
    subjects: readonly SourceSubject[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, ScopeAnswer>> {
    const nowMs = clock.wallMs();
    dropOld(nowMs);
    const checks = subjects.map((subject) => {
      const key = subjectKey(subject);
      const check = kept.get(key) ?? startCheck(scope, subject, nowMs, signal);
      kept.set(key, check);
      return [key, check] as const;
    });
    await endedWithin(
      checks.map(([, check]) => check),
      waitMs,
    );
    const answers = new Map<string, ScopeAnswer>();
    for (const [key, check] of checks) {
      if (check.answer === undefined) continue;
      answers.set(key, check.answer);
      if (kept.get(key) === check) kept.delete(key);
    }
    return answers;
  }

  /** The mapped repositories that the team's binding names, if there are any. */
  function confirmedOf(teamId: string, answer: ScopeAnswer | undefined) {
    const tracker = trackerFor(teamId);
    if (answer?.kind !== "served" || !tracker || !isTrackerReadable(tracker))
      return undefined;
    const target = tracker.teams.find((team) => team.teamId === teamId);
    if (!target) return undefined;
    const confirmed = teamRepositories(target).filter((repository) =>
      trackerBindingMatchesRepository(
        answer.trackerBinding,
        source.forgeId,
        repository,
      ),
    );
    return confirmed.length > 0
      ? new Set(confirmed.map(({ repositoryId }) => repositoryId))
      : undefined;
  }

  /** What the bindings say of the repositories, teams and projects with a marked issue. */
  return async (
    candidates: readonly PickupCandidate[],
    signal: AbortSignal,
  ): Promise<PickupBindings> => {
    const repositories = new Map(
      candidates.map(({ names, issue }) => {
        const { repository } = names.resolve(issue.item);
        return [repository, repositorySubject(source, repository)] as const;
      }),
    );
    const teams = new Map(
      candidates.flatMap(({ teamId }) => {
        const tracker = teamId === undefined ? undefined : trackerFor(teamId);
        return tracker && teamId !== undefined
          ? [[teamId, trackerSubject(tracker.organizationId, teamId)] as const]
          : [];
      }),
    );
    const subjects = [...repositories.values(), ...teams.values()];
    const answers = await ask(subjects, signal);
    const answerTo = (subject: SourceSubject) =>
      answers.get(subjectKey(subject));
    return {
      served: new Set(
        [...repositories]
          .filter(([, subject]) => answerTo(subject)?.kind === "served")
          .map(([repository]) => repository),
      ),
      servedTeams: new Map(
        [...teams].flatMap(([teamId, subject]) => {
          const confirmed = confirmedOf(teamId, answerTo(subject));
          return confirmed ? [[teamId, confirmed] as const] : [];
        }),
      ),
      unsure:
        [...answers.values()].some(({ kind }) => kind === "unavailable") ||
        [...teams.keys()].some((teamId) => {
          const tracker = trackerFor(teamId);
          return tracker !== undefined && !isTrackerReadable(tracker);
        }),
      pending: subjects.some((subject) => answerTo(subject) === undefined),
    };
  };
}
