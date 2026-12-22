// Scope: offers made without a command. After a decision that could matter, and
// when a stored deadline passes, the Hub evaluates every open issue with the
// pickup label (GitHub and Linear), offers each eligible one to a host that may
// take it, and keeps why each of the others waits. Nothing else starts an
// evaluation.
import {
  DEFAULT_HOLD_LABELS,
  matchedHoldLabel,
} from "@jig/protocol/hold-labels";
import type { HubClock } from "../core/clock.ts";
import {
  type EligibilityResult,
  evaluateEligibility,
  type WaitingItem,
} from "../core/eligibility/index.ts";
import type {
  GithubRepository,
  ManagedBase,
  ScopeAnswer,
} from "../intake/index.ts";
import type {
  PickupIssue,
  PickupWork,
  RecoveredHubStorage,
  RepoHoldLabels,
} from "../storage/index.ts";
import { reofferDispatches } from "./dispatch.ts";
import { type HostChoices, hostChoice, offerToHost } from "./host-choice.ts";
import {
  type InTurn,
  type IssueSource,
  pickupTerms,
  repoName,
  repositorySubject,
  trackerBindingMatchesRepository,
  trackerSubject,
} from "./issue-offers.ts";
import type { Priorities, PriorityOrder } from "./priorities.ts";
import {
  type Answers,
  eligibilityInput,
  type IssueNames,
  issueNames,
  keptPickup,
  linearIssueNames,
  type PickupCandidate,
  unboundTeam,
  UNREAD_BASE,
  withoutBase,
  withoutHost,
} from "./pickup-input.ts";

export interface PickupOptions {
  readonly storage: RecoveredHubStorage;
  readonly clock: Pick<HubClock, "wallMs" | "sleep">;
  readonly random: (size: number) => Buffer;
  readonly source: IssueSource;
  /** The label a person puts on a GitHub issue that the Hub may start. */
  readonly label?: string | undefined;
  readonly inTurn: InTurn;
  /** The declared priorities. Without them the tracker's priority decides. */
  readonly priorities?: Priorities | undefined;
  /** How long one evaluation waits for binding checks; the rest stay with a later one. */
  readonly bindingWaitMs?: number | undefined;
}

/** How soon a decision is noticed. A look reads one number. */
const LOOK_MS = 1_000;
/** When a source or an offer that failed is tried again. */
const RETRY_MS = 60_000;
const READ_MS = 20_000;
/** How long one evaluation waits for binding checks; the rest stay with a later one. */
const BINDING_WAIT_MS = 5_000;
/** The most unknown dependencies read for one evaluation. */
const MAX_READS = 100;

interface Looked {
  readonly meta: Pick<PickupWork, "nowMs" | "quarantine" | "hostReady">;
  readonly candidates: readonly PickupCandidate[];
  readonly githubIssues: readonly PickupIssue[];
  readonly linearIssues: readonly PickupIssue[];
}

/** What to keep of a waiting candidate, or nothing when it is gone. A base
 * that could not be read is named by why. */
function keptOf(
  candidate: PickupCandidate | undefined,
  item: Parameters<typeof keptPickup>[1],
  wait: Parameters<typeof keptPickup>[2],
  base: ManagedBase | string | undefined,
  waitingForHost: boolean,
) {
  if (!candidate) return [];
  const refusal = typeof base === "string" ? base : undefined;
  const kept = keptPickup(candidate.issue, item, wait, refusal);
  return [
    waitingForHost
      ? { ...kept, record: { ...kept.record, waitingForHost: true as const } }
      : kept,
  ];
}

/** Split candidates into those eligible for evaluation and Linear items whose team is unbound. */
function partitionByTeam(
  candidates: readonly PickupCandidate[],
  servedTeams: ReadonlySet<string>,
) {
  const evaluable: PickupCandidate[] = [];
  const unbound: { candidate: PickupCandidate; repo: string }[] = [];
  for (const candidate of candidates) {
    if (candidate.teamId !== undefined && !servedTeams.has(candidate.teamId)) {
      const { repository } = candidate.names.resolve(candidate.issue.item.item);
      unbound.push({ candidate, repo: repoName(repository) });
    } else {
      evaluable.push(candidate);
    }
  }
  return { evaluable, unbound };
}

export interface PickupDecision {
  readonly result: EligibilityResult;
  readonly waiting: readonly WaitingItem[];
  readonly evaluable: readonly PickupCandidate[];
  readonly unbound: readonly {
    readonly candidate: PickupCandidate;
    readonly repo: string;
  }[];
}

/** The poller's pure offer decision shared with read-only workspace checks. */
export function decidePickups(
  candidates: readonly PickupCandidate[],
  meta: Pick<PickupWork, "nowMs" | "quarantine" | "hostReady">,
  answers: Answers,
  {
    afterRepo,
    order,
  }: { afterRepo?: string | undefined; order?: PriorityOrder | undefined } = {},
): PickupDecision {
  const servedTeams = answers.servedTeams ?? new Set<string>();
  const { evaluable, unbound } = partitionByTeam(candidates, servedTeams);
  const input = eligibilityInput(evaluable, meta, answers, order);
  const repos = new Set(input.repos.map(({ repo }) => repo));
  const next =
    afterRepo === undefined
      ? 0
      : [...repos].filter((repo) => repo <= afterRepo).length;
  // The evaluator uses two ticks per repository and wraps at the end.
  const result = evaluateEligibility({
    ...input,
    turnState: { turnIndex: 2 * next },
  });
  const waiting: WaitingItem[] = [
    ...result.waiting,
    ...unbound.map(({ candidate, repo }) =>
      unboundTeam(candidate.issue.workId, repo),
    ),
  ];
  return { result, waiting, evaluable, unbound };
}

export function createPickups(options: PickupOptions) {
  const { storage, clock, random, source, priorities } = options;
  const bindingWaitMs = options.bindingWaitMs ?? BINDING_WAIT_MS;
  const { repositories, linear } = source;
  const githubLabel = options.label;
  let lastOfferedRepo: string | undefined;
  const linearLabel =
    linear && linear.teams.length > 0 ? linear.pickupLabel : undefined;
  const githubNames = issueNames(source);
  const linearNames = linear
    ? linearIssueNames(source.forgeId, linear)
    : undefined;

  /** The marked issues, and whether any host may be offered work now. */
  function look(choice: HostChoices): Looked {
    const github =
      githubLabel === undefined
        ? undefined
        : storage.pickupWork({
            partition: githubNames.partition,
            repositoryIds: repositories.map(({ repositoryId }) => repositoryId),
            label: githubLabel,
            workIdOf: githubNames.workIdOf,
          });
    const linearWork =
      linear && linearNames && linearLabel !== undefined
        ? storage.pickupWork({
            partition: linearNames.partition,
            repositoryIds: linear.teams.map(({ teamId }) => teamId),
            label: linearLabel,
            workIdOf: linearNames.workIdOf,
          })
        : undefined;
    const base = github ??
      linearWork ?? {
        nowMs: clock.wallMs(),
        quarantine: storage.quarantine(),
      };
    const githubIssues = github?.issues ?? [];
    const linearIssues = linearWork?.issues ?? [];
    const candidates: PickupCandidate[] = [
      ...githubIssues.map((issue) => ({ names: githubNames, issue })),
      ...(linearNames
        ? linearIssues.map((issue) => ({
            names: linearNames,
            issue,
            teamId: linearNames.nameOf(issue.item.item).repositoryId,
          }))
        : []),
    ];
    return {
      meta: {
        nowMs: base.nowMs,
        quarantine: base.quarantine,
        hostReady: choice.servedRepositories().size > 0,
      },
      candidates,
      githubIssues,
      linearIssues,
    };
  }

  /** Read unknown dependencies in one partition. */
  async function readPartitionBlockers(
    names: IssueNames,
    namespaces: readonly string[],
    issues: readonly PickupIssue[],
    signal: AbortSignal,
  ): Promise<void> {
    if (issues.length === 0) return;
    const { partition } = names;
    const unread = new Set(
      issues
        .flatMap(({ blockers }) => blockers)
        .filter((b) => b.partition === partition && b.state === undefined)
        .map(({ item }) => item),
    );
    if (unread.size === 0) return;
    const due = namespaces.flatMap((namespace) => {
      const listed = [...unread]
        .filter((item) => names.nameOf(item).repositoryId === namespace)
        .map((item) => ({
          itemId: names.nameOf(item).number,
          updatedAtMs: 0,
          labels: null,
        }));
      return storage.issuesToRead({
        partition,
        namespace,
        issues: listed,
        complete: false,
        nowMs: clock.wallMs(),
        since: 0,
      });
    });
    for (const captured of due.slice(0, MAX_READS))
      await source.refresher.refreshUnmoved(captured, signal, "pickup");
  }

  /** Read the dependencies that nothing ever named to the Hub, such as an
   * issue that was closed before the Hub knew its repository or team. */
  async function readBlockers(
    looked: Looked,
    signal: AbortSignal,
  ): Promise<void> {
    await readPartitionBlockers(
      githubNames,
      repositories.map(({ repositoryId }) => repositoryId),
      looked.githubIssues,
      signal,
    );
    if (linear && linearNames)
      await readPartitionBlockers(
        linearNames,
        linear.teams.map(({ teamId }) => teamId),
        looked.linearIssues,
        signal,
      );
  }

  /** The repositories and Linear teams with a marked issue that are bound to
   * this Hub, whether a binding could not be verified now, and whether a
   * binding check is still running for a later evaluation. */
  async function bindings({ candidates }: Looked, signal: AbortSignal) {
    const wantedRepos = new Set(
      candidates.map(
        ({ names, issue }) => names.resolve(issue.item.item).repository,
      ),
    );
    const wantedTeams = linear
      ? new Set(
          candidates.flatMap(({ teamId }) =>
            teamId === undefined ? [] : [teamId],
          ),
        )
      : new Set<string>();
    const targetByTeam = linear
      ? new Map(linear.teams.map((t) => [t.teamId, t.repository]))
      : new Map<string, GithubRepository>();
    const repoAnswers = new Map<GithubRepository, ScopeAnswer>();
    const teamAnswers = new Map<string, ScopeAnswer>();
    const checks: Promise<void>[] = [];
    const check = (
      subject: Parameters<IssueSource["scope"]["check"]>[0],
      record: (answer: ScopeAnswer) => void,
    ) => {
      checks.push(
        source.scope
          .check(subject, true, signal)
          .then(record, () =>
            record({ kind: "unavailable", cause: "binding-check-failed" }),
          ),
      );
    };
    for (const repository of wantedRepos)
      check(repositorySubject(source, repository), (answer) =>
        repoAnswers.set(repository, answer),
      );
    if (linear)
      for (const teamId of wantedTeams)
        check(trackerSubject(linear.organizationId, teamId), (answer) =>
          teamAnswers.set(teamId, answer),
        );
    // Side by side and bounded: checks whose answers came decide now, and a
    // slow registry leaves its sources to a later evaluation.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(checks),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, bindingWaitMs);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    const served = new Set<GithubRepository>();
    const servedTeams = new Set<string>();
    let unsure = false;
    let pending = false;
    for (const repository of wantedRepos) {
      const answer = repoAnswers.get(repository);
      if (answer === undefined) {
        pending = true;
        unsure = true;
        continue;
      }
      if (answer.kind === "served") served.add(repository);
      unsure ||= answer.kind === "unavailable";
    }
    for (const teamId of wantedTeams) {
      const answer = teamAnswers.get(teamId);
      if (answer === undefined) {
        pending = true;
        unsure = true;
        continue;
      }
      const targetRepo = targetByTeam.get(teamId);
      if (
        answer.kind === "served" &&
        targetRepo !== undefined &&
        trackerBindingMatchesRepository(
          answer.trackerBinding,
          source.forgeId,
          targetRepo,
        )
      )
        servedTeams.add(teamId);
      unsure ||= answer.kind === "unavailable";
    }
    return { served, servedTeams, unsure, pending };
  }

  async function persistBaseHolds(
    repositoryId: string,
    base: Awaited<ReturnType<IssueSource["reader"]["base"]>>,
  ) {
    const holds = base.ok
      ? base.value.holdLabels
      : source.reader.holdLabels?.(repositoryId) === null
        ? null
        : undefined;
    const observedAtMs = base.ok
      ? (base.value.holdLabelsObservedAtMs ?? clock.wallMs())
      : (source.reader.holdLabelsObservedAtMs?.(repositoryId) ??
        clock.wallMs());
    if (holds !== undefined)
      await storage.recordRepoHoldLabels(repositoryId, holds, observedAtMs);
  }

  async function readBases(wanted: ReadonlySet<string>, signal: AbortSignal) {
    const bases = new Map<GithubRepository, ManagedBase | string>();
    for (const repository of repositories) {
      if (!wanted.has(repoName(repository))) continue;
      const base = await source.reader.base(
        repository,
        AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]),
      );
      await persistBaseHolds(repository.repositoryId, base);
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
   * take it now, else whether the offer was recorded. */
  function offerIssue(
    { issue, names }: PickupCandidate,
    base: ManagedBase,
    wait: EligibilityResult["nextWaits"][string] | undefined,
  ): Promise<boolean | undefined> {
    const { repository, number, ...own } = names.resolve(issue.item.item);
    const repo = repoName(repository);
    return offerToHost(
      options,
      { repo, workId: issue.workId },
      (host, lifetimeMs) =>
        storage.offerWork({
          ...pickupTerms(own, host, {
            offerId: random(16).toString("hex"),
            watermark: issue.watermark,
            repo,
            number,
            ...base,
          }),
          lifetimeMs,
          evaluated: {
            generation: issue.evaluation,
            ...(wait ? { wait } : {}),
          },
        }),
    );
  }

  /** Look again, evaluate, and record what came of it. Answers when stored
   * time alone can change the outcome, and whether a step failed. */
  async function decide(
    choice: HostChoices,
    answers: Answers,
  ): Promise<{ dueAtMs: number | null; failed: boolean }> {
    const looked = look(choice);
    const decision = decidePickups(looked.candidates, looked.meta, answers, {
      afterRepo: lastOfferedRepo,
      order: priorities?.order(),
    });
    const { result } = decision;
    const byWorkId = new Map(
      looked.candidates.map((candidate) => [candidate.issue.workId, candidate]),
    );
    const offered: string[] = [];
    const waiting = [...decision.waiting];
    const withoutServingHost = new Set<string>();
    const unusable = new Map<string, ManagedBase | string | undefined>();
    let failed = false;
    for (const offer of result.offers) {
      const { workId, target } = offer;
      const candidate = byWorkId.get(workId);
      if (!candidate || target.targetKind !== "pickup") continue;
      const { repository } = candidate.names.resolve(candidate.issue.item.item);
      const base = answers.bases.get(repository);
      if (typeof base !== "object" || target.baseSha === UNREAD_BASE) {
        waiting.push(withoutBase(offer));
        unusable.set(workId, base);
        failed = true;
        continue;
      }
      const ok = await offerIssue(candidate, base, result.nextWaits[workId]);
      // A slot frees without a decision of the Hub, so this looks again.
      if (ok === undefined) {
        withoutServingHost.add(workId);
        waiting.push(withoutHost(offer));
      } else offered.push(workId);
      if (ok) lastOfferedRepo = offer.repo;
      failed ||= !ok;
    }
    const kept = waiting.flatMap((item) =>
      keptOf(
        byWorkId.get(item.workId),
        item,
        result.nextWaits[item.workId],
        unusable.get(item.workId),
        withoutServingHost.has(item.workId),
      ),
    );
    const stored = await storage.keepPickups(kept, offered);
    const { active, endsAtMs } = looked.meta.quarantine;
    return {
      dueAtMs: active ? endsAtMs : result.nextDeadlineMs,
      failed: failed || !stored.ok,
    };
  }

  /** What could be offered once the bases are read. The answer with a base also
   * tells the record of its repository, so no order counts until each is known. */
  function offersBeforeBases({ candidates, meta }: Looked, before: Answers) {
    const known = priorities?.knows(
      candidates.map(
        ({ names, issue }) => names.resolve(issue.item.item).repository,
      ),
    );
    const {
      result: { offers },
    } = decidePickups(candidates, meta, before, {
      order: known ? priorities?.order() : undefined,
    });
    if (known) priorities?.noteReady(offers.map(({ lane }) => lane));
    return offers;
  }

  /** Evaluate every marked issue once. Answers when to do it again if nothing
   * is decided until then. */
  async function evaluate(signal: AbortSignal): Promise<number | null> {
    const choice = hostChoice(storage, clock.wallMs());
    await readBlockers(look(choice), signal);
    const looked = look(choice);
    const { served, servedTeams, unsure, pending } = await bindings(
      looked,
      signal,
    );
    const scope = choice.servedRepositories();
    const granted = new Set(
      repositories.filter((repository) => scope.has(repoName(repository))),
    );
    const readHoldLabels = () =>
      new Map(
        repositories.map((repository) => {
          const cached = source.reader.holdLabels?.(repository.repositoryId);
          return [
            repository,
            cached !== undefined
              ? cached
              : storage.repoHoldLabels(repository.repositoryId),
          ] as const;
        }),
      );
    const initialHoldLabels = readHoldLabels();
    const before: Answers = {
      served,
      servedTeams,
      granted,
      bases: new Map(),
      holdLabels: initialHoldLabels,
    };
    const offers = offersBeforeBases(looked, before);
    const wanted = policyRefreshRepos(
      offers.map(({ repo }) => repo),
      looked.candidates,
      served,
      granted,
      initialHoldLabels,
    );
    const bases = await readBases(wanted, signal);
    if (signal.aborted) return null;
    const { dueAtMs, failed } = await decide(choice, {
      ...before,
      bases,
      holdLabels: readHoldLabels(),
    });
    const again =
      unsure || pending || failed || choice.awaited
        ? clock.wallMs() + (pending ? bindingWaitMs : RETRY_MS)
        : null;
    return earlier(dueAtMs, again);
  }

  return { evaluate };
}

function policyRefreshRepos(
  offerRepos: readonly string[],
  candidates: readonly PickupCandidate[],
  served: ReadonlySet<GithubRepository>,
  granted: ReadonlySet<GithubRepository>,
  holdLabels: ReadonlyMap<GithubRepository, RepoHoldLabels>,
): ReadonlySet<string> {
  const wanted = new Set(offerRepos);
  for (const { names, issue } of candidates) {
    const { repository } = names.resolve(issue.item.item);
    if (!served.has(repository) || !granted.has(repository)) continue;
    const holds = holdLabels.get(repository);
    if (holds === null) {
      wanted.add(repoName(repository));
      continue;
    }
    const matched = matchedHoldLabel(
      issue.item.labels,
      holds ?? DEFAULT_HOLD_LABELS,
    );
    if (matched !== undefined && matched !== DEFAULT_HOLD_LABELS[0])
      wanted.add(repoName(repository));
  }
  return wanted;
}

function earlier(due: number | null, retry: number | null): number | null {
  return due === null || retry === null ? (due ?? retry) : Math.min(due, retry);
}

/** Evaluate after every decision of the Hub and at each stored deadline, until
 * the program stops. Explicit dispatches can wait without a pickup label. */
export function startPickups(
  options: Omit<PickupOptions, "source" | "label"> & {
    readonly source: IssueSource | undefined;
    readonly onDefect: () => void;
  },
): AsyncDisposable | undefined {
  const { storage, clock, source, onDefect } = options;
  const githubLabel = source?.pickupLabel;
  const linearLabel =
    source?.linear && source.linear.teams.length > 0
      ? source.linear.pickupLabel
      : undefined;
  if (!source) return undefined;
  const { evaluate } = createPickups({
    ...options,
    source,
    label: githubLabel,
  });
  const stopping = new AbortController();
  const { signal } = stopping;

  async function evaluateWaiting(from: IssueSource) {
    const retry = await reofferDispatches(options, from, signal);
    const due =
      githubLabel === undefined && linearLabel === undefined
        ? null
        : await evaluate(signal);
    return earlier(due, retry);
  }

  async function run(from: IssueSource): Promise<void> {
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
          dueAtMs = await evaluateWaiting(from);
        }
      } catch {
        dueAtMs = clock.wallMs() + RETRY_MS;
        onDefect();
      }
      await clock.sleep(LOOK_MS, signal);
    }
  }

  const running = run(source);
  return {
    async [Symbol.asyncDispose]() {
      stopping.abort();
      await running;
    },
  };
}
