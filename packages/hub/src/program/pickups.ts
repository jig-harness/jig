// Scope: offers made without a command. After a decision that could matter, and
// when a stored deadline passes, the Hub evaluates every open issue with the
// pickup label, offers each eligible one to a host that may take it, and keeps
// why each of the others waits. Nothing else starts an evaluation.
import type { HubClock } from "../core/clock.ts";
import {
  type EligibilityResult,
  evaluateEligibility,
} from "../core/eligibility/index.ts";
import type { GithubRepository, ManagedBase } from "../intake/index.ts";
import type { PickupWork, RecoveredHubStorage } from "../storage/index.ts";
import { type HostChoices, hostChoice } from "./host-choice.ts";
import {
  type InTurn,
  type IssueSource,
  pickupTerms,
  repoName,
  repositorySubject,
} from "./issue-offers.ts";
import {
  type Answers,
  eligibilityInput,
  issueNames,
  keptPickup,
  UNREAD_BASE,
  withoutBase,
  withoutHost,
} from "./pickup-input.ts";

export interface PickupOptions {
  readonly storage: RecoveredHubStorage;
  readonly clock: Pick<HubClock, "wallMs" | "sleep">;
  readonly random: (size: number) => Buffer;
  readonly source: IssueSource;
  /** The label a person puts on an issue that the Hub may start. */
  readonly label: string;
  readonly inTurn: InTurn;
}

/** How soon a decision is noticed. A look reads one number. */
const LOOK_MS = 1_000;
/** When a source or an offer that failed is tried again. */
const RETRY_MS = 60_000;
const READ_MS = 20_000;
/** The most unknown dependencies read for one evaluation. */
const MAX_READS = 100;

export function createPickups(options: PickupOptions) {
  const { storage, clock, random, source, label, inTurn } = options;
  const { repositories } = source;
  const names = issueNames(source);
  const { partition } = names;

  /** The marked issues, and whether any host may be offered work now. */
  const look = (choice: HostChoices): PickupWork => ({
    ...storage.pickupWork({
      partition,
      repositoryIds: repositories.map(({ repositoryId }) => repositoryId),
      label,
      workIdOf: names.workIdOf,
    }),
    hostReady: choice.servedRepositories().size > 0,
  });

  /** Read the dependencies that nothing ever named to the Hub, such as an
   * issue that was closed before the Hub knew its repository. */
  async function readBlockers(
    { issues }: PickupWork,
    signal: AbortSignal,
  ): Promise<void> {
    const unread = new Set(
      issues
        .flatMap(({ blockers }) => blockers)
        .filter((b) => b.partition === partition && b.state === undefined)
        .map(({ item }) => item),
    );
    const due = repositories.flatMap((repository) => {
      const listed = [...unread]
        .filter((item) => names.find(item) === repository)
        .map((item) => ({
          itemId: names.nameOf(item).number,
          updatedAtMs: 0,
          labels: null,
        }));
      return storage.issuesToRead({
        partition,
        namespace: repository.repositoryId,
        issues: listed,
        complete: false,
        nowMs: clock.wallMs(),
        since: 0,
      });
    });
    for (const captured of due.slice(0, MAX_READS))
      await source.refresher.refreshUnmoved(captured, signal);
  }

  /** The repositories with a marked issue that are bound to this Hub, and
   * whether a binding could not be verified now. */
  async function bindings({ issues }: PickupWork) {
    const served = new Set<GithubRepository>();
    let unsure = false;
    for (const repository of repositories) {
      if (!issues.some(({ item }) => names.find(item.item) === repository))
        continue;
      const answer = await source.scope.check(
        repositorySubject(source, repository),
      );
      if (answer.kind === "served") served.add(repository);
      unsure ||= answer.kind === "unavailable";
    }
    return { served, unsure };
  }

  async function readBases(wanted: ReadonlySet<string>, signal: AbortSignal) {
    const bases = new Map<GithubRepository, ManagedBase | string>();
    for (const repository of repositories) {
      if (!wanted.has(repoName(repository))) continue;
      const base = await source.reader.base(
        repository,
        AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]),
      );
      bases.set(
        repository,
        base.ok
          ? base.value
          : (base.failure.cause ??
              "The Hub could not read the managed base branch."),
      );
    }
    return bases;
  }

  /** Offer one eligible issue to a host. Answers undefined when no host may
   * take it now, else whether the offer was recorded. A slot frees, or a host
   * comes back, without a decision of the Hub, so the caller tries again. */
  async function offerIssue(
    choice: HostChoices,
    issue: PickupWork["issues"][number],
    base: ManagedBase,
    wait: EligibilityResult["nextWaits"][string] | undefined,
  ): Promise<boolean | undefined> {
    const { repository, number, ...own } = names.resolve(issue.item.item);
    const repo = repoName(repository);
    const { host } = choice.pick(repo);
    if (!host) return undefined;
    const { ok } = await inTurn(() =>
      storage.offerWork({
        ...pickupTerms(own, host, {
          offerId: random(16).toString("hex"),
          watermark: issue.watermark,
          repo,
          number,
          ...base,
        }),
        evaluated: {
          generation: issue.evaluation,
          ...(wait ? { wait } : {}),
        },
      }),
    );
    if (ok) choice.took(host.hostId);
    return ok;
  }

  /** Look again, evaluate, and record what came of it. Answers when stored
   * time alone can change the outcome, and whether a step failed. */
  async function decide(
    choice: HostChoices,
    answers: Answers,
  ): Promise<{ dueAtMs: number | null; failed: boolean }> {
    const work = look(choice);
    const result = evaluateEligibility(eligibilityInput(names, work, answers));
    const issues = new Map(work.issues.map((issue) => [issue.workId, issue]));
    const offered: string[] = [];
    const waiting = [...result.waiting];
    const baseRefusals = new Map<string, string>();
    let failed = false;
    for (const offer of result.offers) {
      const { workId, target } = offer;
      const issue = issues.get(workId);
      if (!issue || target.targetKind !== "pickup") continue;
      const { repository } = names.resolve(issue.item.item);
      const base = answers.bases.get(repository);
      if (typeof base !== "object" || target.baseSha === UNREAD_BASE) {
        waiting.push(withoutBase(offer));
        if (typeof base === "string") baseRefusals.set(workId, base);
        failed = true;
        continue;
      }
      const ok = await offerIssue(
        choice,
        issue,
        base,
        result.nextWaits[workId],
      );
      if (ok === undefined) waiting.push(withoutHost(offer));
      else offered.push(workId);
      failed ||= !ok;
    }
    const kept = waiting.flatMap((item) => {
      const issue = issues.get(item.workId);
      return issue
        ? [
            keptPickup(
              issue,
              item,
              result.nextWaits[item.workId],
              baseRefusals.get(item.workId),
            ),
          ]
        : [];
    });
    const stored = await storage.keepPickups(kept, offered);
    const { active, endsAtMs } = work.quarantine;
    return {
      dueAtMs: active ? endsAtMs : result.nextDeadlineMs,
      failed: failed || !stored.ok,
    };
  }

  /** Evaluate every marked issue once. Answers when to do it again if nothing
   * is decided until then. */
  async function evaluate(signal: AbortSignal): Promise<number | null> {
    const choice = hostChoice(storage, clock.wallMs());
    await readBlockers(look(choice), signal);
    const work = look(choice);
    const { served, unsure } = await bindings(work);
    const scope = choice.servedRepositories();
    const granted = new Set(
      repositories.filter((repository) => scope.has(repoName(repository))),
    );
    const before = { served, granted, bases: new Map() };
    const { offers } = evaluateEligibility(
      eligibilityInput(names, work, before),
    );
    const bases = await readBases(
      new Set(offers.map(({ repo }) => repo)),
      signal,
    );
    if (signal.aborted) return null;
    const { dueAtMs, failed } = await decide(choice, { ...before, bases });
    const again = unsure || failed ? clock.wallMs() + RETRY_MS : null;
    return dueAtMs === null || again === null
      ? (dueAtMs ?? again)
      : Math.min(dueAtMs, again);
  }

  return { evaluate };
}

/** Evaluate after every decision of the Hub and at each stored deadline, until
 * the program stops. Without a pickup label there is nothing to evaluate. */
export function startPickups(
  options: Omit<PickupOptions, "source" | "label"> & {
    readonly source: IssueSource | undefined;
    readonly onDefect: () => void;
  },
): AsyncDisposable | undefined {
  const { storage, clock, source, onDefect } = options;
  const label = source?.pickupLabel;
  if (source === undefined || label === undefined) return undefined;
  const { evaluate } = createPickups({ ...options, source, label });
  const stopping = new AbortController();
  const { signal } = stopping;

  async function run(): Promise<void> {
    let seen: number | undefined;
    let dueAtMs: number | null = null;
    while (!signal.aborted) {
      try {
        const decisions = storage.decisions();
        if (
          decisions !== seen ||
          (dueAtMs !== null && dueAtMs <= clock.wallMs())
        ) {
          // Read before the evaluation, so one made during it counts as new.
          seen = decisions;
          dueAtMs = await evaluate(signal);
        }
      } catch {
        dueAtMs = clock.wallMs() + RETRY_MS;
        onDefect();
      }
      await clock.sleep(LOOK_MS, signal);
    }
  }

  const running = run();
  return {
    async [Symbol.asyncDispose]() {
      stopping.abort();
      await running;
    },
  };
}
