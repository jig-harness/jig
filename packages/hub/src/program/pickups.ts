import { type PlaceNotes, placeNotes } from "../storage/place-waits.ts";
import { reviewerHoldMessage } from "../storage/reviewer-health.ts";
import { observeLoopPass } from "../adapters/loop-stalls.ts";
// Scope: offers made without a command. After a decision that could matter, and
// when a stored deadline passes, the Hub evaluates every open issue with the
// pickup label (of every configured tracker), offers each eligible one to a host that may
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
import {
  type GithubRepository,
  type ManagedBase,
  type RouteRefusal,
  routeRefusalText,
} from "../intake/index.ts";
import type {
  PickupWork,
  RecoveredHubStorage,
  RepoHoldLabels,
} from "../storage/index.ts";
import type { KeptPickup, PickupQuery } from "../storage/pickups.ts";
import { createHeldReads, reofferDispatches } from "./dispatch.ts";
import {
  type HostChoices,
  hostChoice,
  NO_ALLOWED_RUNNER,
  noTestPostgres,
  offerToHost,
} from "./host-choice.ts";
import {
  type InTurn,
  type IssueSource,
  isWorkReadable,
  pickupTerms,
  repoName,
  trackerSources,
} from "./issue-offers.ts";
import type { Priorities, PriorityOrder } from "./priorities.ts";
import { BINDING_WAIT_MS, createPickupBindings } from "./pickup-bindings.ts";
import { createPickupConfirmation } from "./pickup-confirmation.ts";
import {
  type Answers,
  eligibilityInput,
  type IssueNames,
  issueNames,
  isReturnedLinearDispatch,
  keptPickup,
  linearIssueNames,
  mayBePickedUp,
  notForPickupText,
  refusedPickup,
  type PickupCandidate,
  unboundTeam,
  UNREAD_BASE,
  withoutBase,
  withoutHost,
} from "./pickup-input.ts";
import type { RetryTurns } from "./retry-turns.ts";

export interface PickupOptions {
  readonly storage: RecoveredHubStorage;
  readonly clock: Pick<HubClock, "wallMs" | "sleep">;
  readonly random: (size: number) => Buffer;
  readonly source: IssueSource;
  /** The label a person puts on a GitHub issue that the Hub may start. */
  readonly label?: string | undefined;
  readonly inTurn: InTurn;
  /** Lets the retries that a person asked for go before automatic work. */
  readonly retries?: RetryTurns | undefined;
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
/** The most unknown dependencies read for one evaluation. */
const MAX_READS = 100;
const UNREAD_BASE_CAUSE = "The Hub could not read the managed base branch.";

interface Looked {
  readonly meta: Pick<PickupWork, "nowMs" | "quarantine" | "hostReady">;
  readonly candidates: readonly PickupCandidate[];
}

/** What to keep of a waiting candidate, or nothing when it is gone. A base
 * that could not be read is named by why. */
function keptOf(
  candidate: PickupCandidate | undefined,
  item: Parameters<typeof keptPickup>[1],
  wait: Parameters<typeof keptPickup>[2],
  base: ManagedBase | string | undefined,
  hostRefusal: string | undefined,
  ownRefusal?: string,
) {
  if (!candidate) return [];
  const refusal =
    ownRefusal ??
    notForPickupText(item) ??
    (hostRefusal === "provider-not-allowed"
      ? NO_ALLOWED_RUNNER
      : hostRefusal === "test-postgres-unavailable" &&
          typeof base === "object" &&
          base.testPostgres
        ? noTestPostgres(base.testPostgres.major)
        : typeof base === "string"
          ? base
          : undefined);
  const kept = keptPickup(candidate.issue, item, wait, refusal);
  return [
    hostRefusal && !refusal
      ? {
          ...kept,
          record: {
            ...kept.record,
            waitingForHost: true as const,
            waitingStage: "pickup" as const,
          },
        }
      : kept,
  ];
}

interface UnboundCandidate {
  readonly candidate: PickupCandidate;
  readonly repo: string;
  /** Set when the team is bound, and the issue's labels choose no repository
   * that a person confirmed for it. */
  readonly refusal?: RouteRefusal;
}

/** Split candidates into those eligible for evaluation and tracker items whose
 * team or project is unbound, or whose labels choose no confirmed repository. */
function partitionByTeam(
  candidates: readonly PickupCandidate[],
  servedTeams: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const evaluable: PickupCandidate[] = [];
  const unbound: UnboundCandidate[] = [];
  for (const candidate of candidates) {
    const { teamId, names, issue } = candidate;
    if (teamId === undefined) {
      evaluable.push(candidate);
      continue;
    }
    const { repository, refusal } = names.resolve(issue.item);
    const repo = repoName(repository);
    const confirmed = servedTeams.get(teamId);
    if (!confirmed) unbound.push({ candidate, repo });
    else if (refusal) unbound.push({ candidate, repo, refusal });
    else if (!confirmed.has(repository.repositoryId))
      unbound.push({ candidate, repo, refusal: "repository-unconfirmed" });
    else evaluable.push(candidate);
  }
  return { evaluable, unbound };
}

export interface PickupDecision {
  readonly result: EligibilityResult;
  readonly waiting: readonly WaitingItem[];
  readonly evaluable: readonly PickupCandidate[];
  readonly unbound: readonly UnboundCandidate[];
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
  const servedTeams = answers.servedTeams ?? new Map();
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
  const { storage, clock, random, source, priorities, retries } = options;
  const bindingWaitMs = options.bindingWaitMs ?? BINDING_WAIT_MS;
  const bindings = createPickupBindings({
    source,
    clock,
    waitMs: bindingWaitMs,
  });
  const confirmation = createPickupConfirmation({
    storage,
    source,
    clock,
    retryMs: RETRY_MS,
  });
  const { repositories } = source;
  const githubLabel = options.label;
  let lastOfferedRepo: string | undefined;
  const settingsRetries = new Map<GithubRepository, BaseRetry>();
  const githubNames = issueNames(source);
  const githubQuery =
    repositories.length > 0
      ? {
          partition: githubNames.partition,
          repositoryIds: repositories.map(({ repositoryId }) => repositoryId),
          ...(githubLabel === undefined ? {} : { label: githubLabel }),
          workIdOf: githubNames.workIdOf,
        }
      : undefined;
  const trackers = trackerSources(source).flatMap((tracker) => {
    const { teams, pickupLabel: label } = tracker;
    if (teams.length === 0) return [];
    const names = linearIssueNames(source.forgeId, tracker);
    const query: PickupQuery = {
      partition: names.partition,
      repositoryIds: teams.map(({ teamId }) => teamId),
      ...(label === undefined ? {} : { label }),
      workIdOf: names.workIdOf,
    };
    return [{ names, query }];
  });

  function pullEvidence({ names, issue }: PickupCandidate) {
    const { repository } = names.resolve(issue.item);
    const pulls = storage.linkedPullsInTheWay(issue.workId);
    if (!pulls.length) return undefined;
    const { holdLabelsObservedAtMs: _, ...base } =
      source.reader.knownBase?.(repository) ?? {};
    const links = pulls.map(({ issueDueAtMs: _due, ...pull }) => [
      pull,
      storage.captureSourceTarget(pull).watermark,
    ]);
    return JSON.stringify([
      issue.watermark,
      storage.repoHoldLabels(repository.repositoryId),
      base,
      links,
    ]);
  }

  const readyForBase = (candidate: PickupCandidate) => {
    const { workId } = candidate.issue;
    return !confirmation.waitsForPull(workId, () => pullEvidence(candidate));
  };

  /** The marked issues, and whether any host may be offered work now. */
  function look(choice: HostChoices): Looked {
    const github = githubQuery && storage.pickupWork(githubQuery);
    const tracked = trackers.map(({ names, query }) => ({
      names,
      work: storage.pickupWork(query),
    }));
    const base = github ??
      tracked[0]?.work ?? {
        nowMs: clock.wallMs(),
        quarantine: storage.quarantine(),
      };
    const githubIssues = github?.issues ?? [];
    const candidates: PickupCandidate[] = [
      ...githubIssues.map((issue) => ({ names: githubNames, issue })),
      ...tracked.flatMap(({ names, work }) =>
        work.issues.map((issue) => ({
          names,
          issue: confirmation.waits(issue.workId)
            ? { ...issue, current: false }
            : issue,
          teamId: names.nameOf(issue.item.item).repositoryId,
        })),
      ),
    ];
    return {
      meta: {
        nowMs: base.nowMs,
        quarantine: base.quarantine,
        hostReady: choice.servedRepositories().size > 0,
      },
      candidates,
    };
  }

  /** Read unknown dependencies in one partition. */
  async function readPartitionBlockers(
    names: IssueNames,
    query: PickupQuery,
    unreadItems: readonly string[],
    signal: AbortSignal,
  ): Promise<void> {
    const { partition } = names;
    if (unreadItems.length === 0) return;
    const unread = unreadItems.map(names.nameOf);
    const due = query.repositoryIds.flatMap((namespace) => {
      const listed = unread
        .filter(({ repositoryId }) => repositoryId === namespace)
        .map(({ number }) => ({
          itemId: number,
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
  async function readBlockers(signal: AbortSignal): Promise<void> {
    const github = githubQuery && storage.unreadPickupBlockers(githubQuery);
    const tracked = trackers.map(({ names, query }) => ({
      names,
      query,
      unread: storage.unreadPickupBlockers(query),
    }));
    if (github && githubQuery)
      await readPartitionBlockers(githubNames, githubQuery, github, signal);
    for (const { names, query, unread } of tracked)
      await readPartitionBlockers(names, query, unread, signal);
  }

  /** Read the issues about to be offered of which only their own newer list of
   * closing pull requests can tell that none closes them. */
  async function readClosers(
    { candidates }: Looked,
    offers: EligibilityResult["offers"],
    signal: AbortSignal,
  ): Promise<void> {
    const offered = new Set(offers.map(({ workId }) => workId));
    const due = candidates.filter(
      ({ issue: { workId } }) =>
        offered.has(workId) && storage.closersDue(workId, clock.wallMs()),
    );
    for (const { names, issue } of due.slice(0, MAX_READS))
      await source.refresher.refreshUnmoved(
        {
          partition: names.partition,
          target: issue.item.item,
          watermark: issue.watermark,
        },
        signal,
        "pickup",
      );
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

  async function readBases(
    wanted: ReadonlySet<string>,
    offerRepos: ReadonlySet<string>,
    signal: AbortSignal,
  ) {
    const bases = new Map<GithubRepository, ManagedBase | string>();
    for (const repository of repositories) {
      const name = repoName(repository);
      if (!wanted.has(name)) continue;
      const prior = settingsRetries.get(repository);
      const state = (): BaseState => ({
        refreshOnly: !offerRepos.has(name),
        holds: source.reader.holdLabels?.(repository.repositoryId),
        known: source.reader.knownBase?.(repository),
        nowMs: clock.wallMs(),
      });
      if (prior && retryWaiting(prior, state())) {
        if (prior.refusal) bases.set(repository, prior.refusal);
        continue;
      }
      settingsRetries.delete(repository);
      const base = await source.reader.base(
        repository,
        AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]),
      );
      await persistBaseHolds(repository.repositoryId, base);
      bases.set(
        repository,
        base.ok ? base.value : (base.failure.cause ?? UNREAD_BASE_CAUSE),
      );
      const retry = nextRetry(base, state());
      if (retry) settingsRetries.set(repository, retry);
    }
    return bases;
  }

  /** Offer one eligible issue to a host. */
  function offerIssue(
    candidate: PickupCandidate,
    base: ManagedBase,
    wait: EligibilityResult["nextWaits"][string] | undefined,
    pickupPosition: number | undefined,
    places: PlaceNotes,
  ) {
    const { issue, names } = candidate;
    const { repository, number, ...own } = names.resolve(issue.item);
    const repo = repoName(repository);
    return offerToHost(
      options,
      {
        repo,
        workId: issue.workId,
        allowedProviders: base.allowedProviders,
        testPostgres: base.testPostgres,
      },
      async (host, lifetimeMs) => {
        const watermark = await confirmation.confirm(own.source, issue);
        if (watermark === undefined || !isWorkReadable(source, issue.workId))
          return { ok: false };
        const offered = await storage.offerWork({
          ...pickupTerms(own, host, {
            offerId: random(16).toString("hex"),
            watermark,
            repo,
            number,
            ...base,
          }),
          lifetimeMs,
          ...(isReturnedLinearDispatch(candidate)
            ? { checkTrackerQueue: true }
            : {}),
          evaluated: {
            generation: issue.evaluation,
            ...(pickupPosition === undefined ? {} : { pickupPosition }),
            ...(wait ? { wait } : {}),
          },
        });
        if (offered.ok) confirmation.offered(issue.workId);
        else if (offered.code === "pull-open") {
          const evidence = pullEvidence(candidate);
          if (evidence !== undefined)
            confirmation.pullRefused(issue.workId, evidence);
        }
        return offered;
      },
      retries,
      places,
    );
  }

  function reviewerHolds({ bases, granted }: Answers) {
    const holds = new Map<GithubRepository, string>();
    for (const repository of granted) {
      const base =
        bases.get(repository) ?? source.reader.knownBase?.(repository);
      if (typeof base !== "object") continue;
      const health = storage.reviewerHealth(
        source.forgeId,
        repository.repositoryId,
      );
      if (
        health &&
        health.base === base.baseBranch &&
        health.silentSinceMs !== null
      )
        holds.set(repository, reviewerHoldMessage(health.reviewer));
    }
    return holds;
  }

  /** The offers and the place of each issue, with the retries that a person
   * asked for first. */
  function askedOrder({ offers, pickupOrder }: EligibilityResult) {
    const placed = retries?.askedFirst(pickupOrder, (id) => id) ?? pickupOrder;
    return {
      offers: retries?.askedFirst(offers, ({ workId }) => workId) ?? offers,
      positions: new Map(placed.map((id, position) => [id, position])),
    };
  }

  /** Look again, evaluate, and record what came of it. Answers when stored
   * time alone can change the outcome, and whether a step failed. */
  async function decide(
    choice: HostChoices,
    answers: Answers,
    waits: ReadonlySet<string>,
    places: PlaceNotes,
  ): Promise<{ dueAtMs: number | null; failed: boolean }> {
    const looked = look(choice);
    const holds = reviewerHolds(answers);
    const decision = decidePickups(
      looked.candidates.filter(({ issue }) => !waits.has(issue.workId)),
      looked.meta,
      {
        ...answers,
        reviewerHolds: holds,
      },
      {
        afterRepo: lastOfferedRepo,
        order: priorities?.order(),
      },
    );
    const { result } = decision;
    const { offers, positions } = askedOrder(result);
    const byWorkId = new Map(
      looked.candidates.map((candidate) => [candidate.issue.workId, candidate]),
    );
    // An issue that waits for its pull request keeps its record.
    const offered = [...waits];
    const refused: KeptPickup[] = [];
    const waiting = [...decision.waiting];
    const hostRefusals = new Map<string, string>();
    /** Whether the issue waits for a host with room, by the settings read last:
     * while none has room, they aren't read again. */
    function noteRoom({ names, issue }: PickupCandidate) {
      const { repository } = names.resolve(issue.item);
      const known = source.reader.knownSettings?.(repository);
      if (!known || !mayBePickedUp(issue, known)) return;
      const picked = choice.pick(
        repoName(repository),
        undefined,
        issue.workId,
        false,
        "pickup",
        known.allowedProviders,
        known.testPostgres,
      );
      if (!picked.host && picked.lacks) places[picked.lacks].push(issue.workId);
    }
    function waitForRoom(
      offer: (typeof offers)[number],
      candidate: PickupCandidate,
      skipped: boolean,
    ) {
      const host = skipped && choice.pick(offer.repo, undefined, offer.workId);
      if (!host || host.host) return withoutBase(offer);
      noteRoom(candidate);
      hostRefusals.set(offer.workId, host.why);
      retries?.tried({ repo: offer.repo, workId: offer.workId }, host.why);
      return withoutHost(offer);
    }
    const repositoryOf = ({ names, issue }: PickupCandidate) =>
      names.resolve(issue.item).repository;
    let failed = false;
    for (const offer of confirmation.inOrder(offers)) {
      const { workId, target } = offer;
      const candidate = byWorkId.get(workId);
      if (!candidate || target.targetKind !== "pickup") continue;
      const base = answers.bases.get(repositoryOf(candidate));
      if (typeof base !== "object" || target.baseSha === UNREAD_BASE) {
        waiting.push(waitForRoom(offer, candidate, base === undefined));
        failed = true;
        continue;
      }
      const ok = await offerIssue(
        candidate,
        base,
        result.nextWaits[workId],
        positions.get(workId),
        places,
      );
      // A slot frees without a decision of the Hub, so this looks again.
      if (typeof ok === "string") {
        hostRefusals.set(workId, ok);
        waiting.push(withoutHost(offer));
      } else {
        offered.push(workId);
        refused.push(...refusedPickup(candidate.issue, ok));
      }
      if (ok === true) lastOfferedRepo = offer.repo;
      failed ||= ok !== true;
    }
    const routeRefusals = new Map(
      decision.unbound.flatMap(({ candidate, refusal }) =>
        refusal
          ? [[candidate.issue.workId, routeRefusalText(refusal)] as const]
          : [],
      ),
    );
    const kept = waiting.flatMap((item) => {
      const candidate = byWorkId.get(item.workId);
      const repository = candidate && repositoryOf(candidate);
      const reviewerRefusal =
        repository &&
        item.reasons.some(
          (reason) => reason.code === "held" && reason.source === "repo",
        )
          ? holds.get(repository)
          : undefined;
      const kept = keptOf(
        candidate,
        item,
        result.nextWaits[item.workId],
        repository && answers.bases.get(repository),
        hostRefusals.get(item.workId),
        routeRefusals.get(item.workId) ?? reviewerRefusal,
      );
      const pickupPosition = positions.get(item.workId);
      return pickupPosition === undefined
        ? kept
        : kept.map((entry) => ({
            ...entry,
            record: { ...entry.record, pickupPosition },
          }));
    });
    const stored = await storage.keepPickups(
      [...kept, ...refused],
      offered,
      places,
    );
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
        ({ names, issue }) => names.resolve(issue.item).repository,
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
   * is decided until then. The decision also keeps which dispatches wait for a
   * place. */
  async function evaluate(
    signal: AbortSignal,
    /** What the look at the dispatches found already. */
    places: PlaceNotes = placeNotes(),
  ): Promise<number | null> {
    retries?.begins("pickups");
    confirmation.begins(signal);
    const choice = hostChoice(storage, clock.wallMs());
    await readBlockers(signal);
    const looked = look(choice);
    const { served, servedTeams, unsure, pending } = await bindings(
      looked.candidates,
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
    await readClosers(looked, offers, signal);
    // Asked once, so that no issue is decided without the base it needs.
    const ready = looked.candidates.filter(readyForBase);
    const workIds = new Set(ready.map(({ issue }) => issue.workId));
    const ids = looked.candidates.map(({ issue }) => issue.workId);
    const waits = new Set(ids.filter((id) => !workIds.has(id)));
    const room = ready.filter(({ names, issue }) => {
      const repo = repoName(names.resolve(issue.item).repository);
      return choice.pick(repo, undefined, issue.workId).host;
    });
    const withRoom = new Set(room.map(({ issue }) => issue.workId));
    const offerRepos = new Set(
      offers.filter(({ workId }) => withRoom.has(workId)).map((o) => o.repo),
    );
    const wanted = policyRefreshRepos(
      offerRepos,
      room,
      served,
      granted,
      initialHoldLabels,
    );
    const bases = await readBases(wanted, offerRepos, signal);
    if (signal.aborted) return null;
    const answers = { ...before, bases, holdLabels: readHoldLabels() };
    const { dueAtMs, failed } = await decide(choice, answers, waits, places);
    await retries?.passed("pickups");
    const again =
      unsure || pending || failed || choice.awaited
        ? clock.wallMs() + (pending ? bindingWaitMs : RETRY_MS)
        : null;
    let next = earlier(earlier(dueAtMs, again), confirmation.retryAtMs());
    for (const r of repositories)
      if (wanted.has(repoName(r)))
        next = earlier(next, settingsRetries.get(r)?.due ?? null);
    return next;
  }

  return { evaluate };
}

interface BaseState {
  refreshOnly: boolean;
  holds: RepoHoldLabels | undefined;
  known: ManagedBase | undefined;
  nowMs: number;
}
type BaseRetry = NonNullable<ReturnType<typeof nextRetry>>;
const sameHolds = (a: unknown, b: unknown) =>
  Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((l, i) => l === b[i])
    : a === b;
function retryWaiting({ due, refusal, state: p }: BaseRetry, s: BaseState) {
  const left = due - s.nowMs;
  if (left <= 0 || left > RETRY_MS) return false;
  if (!refusal)
    return s.refreshOnly && sameHolds(s.holds, p.holds) && s.known === p.known;
  if (p.holds === null) return s.holds === null;
  return s.known === p.known || s.known?.allowedProviders === undefined;
}
function nextRetry(
  base: Awaited<ReturnType<IssueSource["reader"]["base"]>>,
  state: BaseState,
) {
  const { code, cause } = base.ok ? {} : base.failure;
  const refusal =
    code === "invalid-reply" ? (cause ?? UNREAD_BASE_CAUSE) : undefined;
  return refusal || (base.ok && state.refreshOnly)
    ? { due: state.nowMs + RETRY_MS, refusal, state }
    : undefined;
}

function policyRefreshRepos(
  offerRepos: Iterable<string>,
  candidates: readonly PickupCandidate[],
  served: ReadonlySet<GithubRepository>,
  granted: ReadonlySet<GithubRepository>,
  holdLabels: ReadonlyMap<GithubRepository, RepoHoldLabels>,
): ReadonlySet<string> {
  const wanted = new Set(offerRepos);
  const baseHold = [DEFAULT_HOLD_LABELS[0] ?? "jig:hold"];
  for (const { names, issue } of candidates) {
    const { repository } = names.resolve(issue.item);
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
    if (matched && !matchedHoldLabel(issue.item.labels, baseHold))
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
  const { storage, clock, source, retries, onDefect } = options;
  const githubLabel = source?.pickupLabel;
  if (!source) return undefined;
  const { evaluate } = createPickups({
    ...options,
    source,
    label: githubLabel,
  });
  const readHeld = createHeldReads(options, source);
  const stopping = new AbortController();
  const { signal } = stopping;

  async function evaluateWaiting(from: IssueSource) {
    await storage.endQuestions();
    const held = await readHeld(signal);
    const places = placeNotes();
    const retry = await reofferDispatches(options, from, signal, places);
    const due = await evaluate(signal, places);
    return earlier(earlier(due, retry), held);
  }

  async function run(from: IssueSource): Promise<void> {
    let seen: number | undefined;
    let dueAtMs: number | null = null;
    let lastNowMs = clock.wallMs();
    while (!signal.aborted) {
      try {
        await observeLoopPass("pickups", async () => {
          const decisions = storage.decisions();
          const nowMs = clock.wallMs();
          if (
            decisions !== seen ||
            (dueAtMs !== null && (dueAtMs <= nowMs || nowMs < lastNowMs))
          ) {
            // Not counted as a look, so this asks again in a second.
            if (retries?.letsFirst("pickups")) return;
            // Read before the evaluation, so one made during it counts as new.
            seen = decisions;
            lastNowMs = nowMs;
            dueAtMs = await evaluateWaiting(from);
          } else lastNowMs = nowMs;
        });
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
