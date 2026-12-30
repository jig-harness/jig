// Scope: the administrator's `dispatch` command: read one issue now through the
// governed source read and offer it to one enrolled host that may take it. Every reason not
// to offer it is refused by name, and nothing is recorded then.
import { matchedHoldLabel } from "@jig/protocol/hold-labels";
import type { HubClock } from "../core/clock.ts";
import {
  type GithubRepository,
  type RefreshResult,
  ANOTHER_HUB,
  REGISTRY_REQUIRED,
  UNCONFIRMED,
} from "../intake/index.ts";
import { RequestRefusal } from "../server/refusal.ts";
import {
  type OfferedWork,
  type RecoveredHubStorage,
  type RepoHoldLabels,
  trackerPartition,
} from "../storage/index.ts";
import { type PlaceNotes, placeNotes } from "../storage/place-waits.ts";
import { sourceItemOf } from "../storage/work-id.ts";
import { keepWorkProviderRefusal } from "../storage/provider-refusal.ts";
import { checkAuthority } from "../viewer/recovery-authority.ts";
import { RefusedCommand } from "./administration-input.ts";
import {
  choosePickupHost,
  type HostChoice,
  hostChoice,
  type NoHost,
  NO_ALLOWED_RUNNER,
  noTestPostgres,
  offerToHost,
} from "./host-choice.ts";
import {
  type InTurn,
  type IssueSource,
  isTrackerReadable,
  isWorkReadable,
  issueWork,
  pickupTerms,
  repoName,
  repositorySubject,
  trackerBindingMatchesRepository,
  trackerIssueWork,
  trackerOf,
  trackerSources,
  trackerSubject,
} from "./issue-offers.ts";
import { readProviderPolicy, sameTestPostgres } from "./provider-policy.ts";
import {
  bindHint,
  confirmHint,
  anotherHubHint,
  registryHint,
} from "./source-binding-commands.ts";
import {
  boundTarget,
  DISPATCH_HELD_REASON,
  dispatchTarget,
  ensureFresh,
  labelLinear,
  mapDispatchRefusal,
  requireDispatchHost,
  requireStartable,
  resolveBase,
  routedTarget,
} from "../viewer/work-dispatch.ts";
import {
  type Obstacle,
  type RefusalReader,
  forOperator,
  obstacleOf,
  offerObstacleAfterReading,
  passedPulls,
  pullReaderOf,
  readDoubted,
} from "../viewer/linked-pulls.ts";

export interface DispatchOptions {
  readonly storage: RecoveredHubStorage;
  readonly clock: Pick<HubClock, "wallMs">;
  readonly random: (size: number) => Buffer;
  readonly source?: IssueSource | undefined;
  /** One command at a time, and none beside an offer the evaluator records: the
   * read of a second one for the same issue would end the first one's offer. */
  readonly inTurn: InTurn;
}

export interface IssueName {
  /** `owner/name` in lower case. */
  readonly repo: string;
  readonly number: string;
}

/** A Linear issue by the key that Linear shows, such as `ENG-42`. */
export interface LinearKey {
  /** In upper case. */
  readonly key: string;
}

/** The command line stops waiting after 30 s. */
export const READ_MS = 20_000;
const REOFFER_RETRY_MS = 60_000;
/** The rest of the held offers wait for the next look, a second later. */
const HELD_READS = 10;
/** A delivery can overtake the read that the offer rests on. */
export const MAX_TRIES = 3;

const REASONS = {
  "quarantine-active": "nothing new is offered during the recovery quarantine",
  "grant-unavailable":
    "the host has not connected with its current grant; start it, then try again",
  "work-held": DISPATCH_HELD_REASON,
  "reviewer-silent":
    "The repository’s reviewer is silent. Work resumes after it reports.",
  "already-offered": "the issue is already offered to a host",
  "already-claimed": "a host already works on the issue",
  "work-completed": "an attempt has completed this issue",
  "publication-unsettled": "an effect of a previous attempt is unsettled",
  "already-published":
    "a pull request of the Hub, or one that it took over, covers this issue",
  "pull-open":
    "an open pull request, or one not read since it changed, says it closes this issue",
  "attempts-exhausted": "the issue has no attempts remaining",
  "stale-evidence": "the issue keeps changing; try again",
  "recovery-paused":
    "the repository's binding ended meanwhile, or is being given back",
} as const;

const refusedFor = ({ code, reason }: Obstacle): RefusedCommand =>
  reason === undefined ? refused(code) : new RefusedCommand(code, reason);

function refused(code: string): RefusedCommand {
  return Object.hasOwn(REASONS, code)
    ? new RefusedCommand(code, REASONS[code as keyof typeof REASONS])
    : new RefusedCommand(code, "the Hub could not record the offer now");
}

const unread = (reason: string) =>
  new RefusedCommand("source-unread", `GitHub could not be read: ${reason}`);

function checkRead(result: RefreshResult): void {
  switch (result.kind) {
    case "refreshed":
      return;
    case "absent":
      throw new RefusedCommand("not-found", "the repository has no such issue");
    case "unread":
      throw result.reason === "stale-evidence"
        ? refused(result.reason)
        : unread(result.reason);
    case "refused":
      throw refused(result.code);
  }
}

export const NO_HOST: Record<NoHost, string> = {
  "no-host": "no host is enrolled",
  "outside-scope": "the grant of no enrolled host names this repository",
  "grant-unavailable": REASONS["grant-unavailable"],
  "hosts-outdated": "every host that serves this repository needs an update",
  "hosts-busy": "no host can take a pickup now",
  "provider-not-allowed": NO_ALLOWED_RUNNER,
  "test-postgres-unavailable":
    "No eligible host provides the PostgreSQL major required by this pickup.",
};

function requireHost(chosen: HostChoice) {
  if (chosen.host) return chosen.host;
  throw new RefusedCommand(
    chosen.why,
    NO_HOST[chosen.why as NoHost] ??
      `The last offer was declined (${chosen.why}).`,
  );
}

/** What the operator does about a source that waits for them. */
const WAITS: ReadonlyMap<string, (owner: string) => string> = new Map([
  [UNCONFIRMED, confirmHint],
  [REGISTRY_REQUIRED, registryHint],
  [ANOTHER_HUB, (owner: string) => anotherHubHint(owner)],
]);

export async function boundRepository(
  source: IssueSource | undefined,
  repo: string,
): Promise<{ source: IssueSource; repository: GithubRepository }> {
  const repository = source?.repositories.find(
    (configured) => repoName(configured) === repo,
  );
  if (!source || !repository)
    throw new RefusedCommand(
      "not-bound",
      "the configuration does not name this repository",
    );
  const answer = await source.scope.check(
    repositorySubject(source, repository),
    true,
  );
  if (answer.kind === "outside")
    throw new RefusedCommand(
      "not-bound",
      answer.bindings === "registry"
        ? "the registry of its owner does not bind the repository to this Hub"
        : `the repository is not bound to this Hub. ${bindHint(repo)}`,
    );
  if (answer.kind === "unavailable") {
    const hint = WAITS.get(answer.cause);
    throw hint
      ? new RefusedCommand(answer.cause, hint(repository.owner.toLowerCase()))
      : new RefusedCommand(
          "binding-unverified",
          `the binding of the repository could not be verified: ${answer.cause}`,
        );
  }
  return { source, repository };
}

/** What the Hub knows of the issue after the read, if it may start. */
function startable(
  storage: RecoveredHubStorage,
  { partition, target }: ReturnType<typeof issueWork>["source"],
  holdLabels: RepoHoldLabels,
) {
  const { watermark } = storage.captureSourceTarget({ partition, target });
  const item = storage.sourceItem(partition, target);
  if (item?.state !== "open")
    throw new RefusedCommand("closed", "the issue is not open");
  // The item keeps its last known labels when a read could not see them all.
  const { issueLabels } = item.families;
  if (!issueLabels || issueLabels.coverage === "unknown")
    throw unread("the issue's labels are not all visible");
  if (holdLabels === null)
    throw new RefusedCommand(
      "base-unavailable",
      "the repository's .config/jig.yaml hold labels are invalid",
    );
  const held = matchedHoldLabel(item.labels, holdLabels);
  if (held)
    throw new RefusedCommand(
      "held",
      `The issue has the label ${held}. Remove that label in the tracker, then dispatch again.`,
    );
  return { title: item.title, watermark };
}

async function resolveHoldLabels(
  storage: RecoveredHubStorage,
  clock: Pick<HubClock, "wallMs">,
  source: IssueSource,
  repositoryId: string,
  base:
    | {
        readonly ok: true;
        readonly value: {
          readonly holdLabels?: RepoHoldLabels;
          readonly holdLabelsObservedAtMs?: number;
        };
      }
    | { readonly ok: false },
): Promise<RepoHoldLabels> {
  if (base.ok && base.value.holdLabels !== undefined) {
    await storage.recordRepoHoldLabels(
      repositoryId,
      base.value.holdLabels,
      base.value.holdLabelsObservedAtMs ?? clock.wallMs(),
    );
    return base.value.holdLabels;
  }
  if (!base.ok && source.reader.holdLabels?.(repositoryId) === null) {
    await storage.recordRepoHoldLabels(
      repositoryId,
      null,
      source.reader.holdLabelsObservedAtMs?.(repositoryId) ?? clock.wallMs(),
    );
    return null;
  }
  return storage.repoHoldLabels(repositoryId);
}

const unknownKeyReason = (source: IssueSource | undefined) =>
  source?.jira !== undefined
    ? "no Linear team or Jira project that maps to a repository of this Hub has an issue with this key"
    : "no Linear team that maps to a repository of this Hub has an issue with this key";

const severalIssuesReason = (source: IssueSource | undefined) =>
  source?.jira !== undefined
    ? "the Hub has read several issues with this key; dispatch one from Work"
    : "the Hub has read several Linear issues with this key; dispatch one from Work";

export function createDispatch(options: DispatchOptions) {
  const { storage, clock, random, inTurn } = options;
  /** The pull requests that the offer went past, for the printed answer. */
  const unreadIn = (reader: RefusalReader, workId: string) => {
    const unreadPulls = passedPulls(storage, reader, workId);
    return unreadPulls === undefined ? {} : { unreadPulls };
  };

  async function offer({ repo, number }: IssueName) {
    const { source, repository } = await boundRepository(options.source, repo);
    const issue = issueWork(source.forgeId, repository.repositoryId, number);
    const { partition, target } = issue.source;
    const { workId } = issue.work;
    const signal = AbortSignal.timeout(READ_MS);
    const reader = forOperator(pullReaderOf(source));
    /** Reading the issue again would end an offer or an attempt that rests on
     * it, so each read comes right after this check. */
    async function checkFree() {
      const obstacle = await offerObstacleAfterReading(
        storage,
        reader,
        issue.work,
        signal,
        true,
      );
      if (obstacle) throw refusedFor(obstacle);
    }

    await checkFree();
    requireHost(
      hostChoice(storage, clock.wallMs()).pick(repo, undefined, workId),
    );
    const base = await source.reader.base(repository, signal);
    const holdLabels = await resolveHoldLabels(
      storage,
      clock,
      source,
      repository.repositoryId,
      base,
    );

    for (let tries = 1; ; tries += 1) {
      await checkFree();
      checkRead(
        await source.refresher.refresh({ partition, target }, signal, "pickup"),
      );
      const { title, watermark } = startable(storage, issue.source, holdLabels);
      await readDoubted(storage, source, workId, signal);
      if (!base.ok) {
        const reason =
          base.failure.cause ??
          "The Hub could not read the managed base branch.";
        await storage.keepDispatchBaseRefusal(
          issue.work,
          issue.source,
          watermark,
          reason,
        );
        throw new RefusedCommand(
          repository.baseBranch === undefined
            ? "source-unread"
            : "base-unavailable",
          reason,
        );
      }
      const { baseBranch, baseSha, allowedProviders, testPostgres } =
        base.value;
      const host = requireHost(
        await choosePickupHost(
          storage,
          repo,
          issue,
          watermark,
          clock.wallMs(),
          allowedProviders,
          testPostgres,
        ),
      );
      const offerId = random(16).toString("hex");
      const offered = await storage.offerWork({
        ...pickupTerms(issue, host, {
          offerId,
          watermark,
          repo,
          number,
          baseBranch,
          baseSha,
          allowedProviders,
          testPostgres,
        }),
        byPerson: true,
      });
      if (offered.ok)
        return {
          workId,
          offerId,
          hostId: host.hostId,
          title,
          baseBranch,
          baseSha,
          ...unreadIn(reader, workId),
        };
      if (offered.code !== "stale-evidence" || tries === MAX_TRIES)
        throw refusedFor(obstacleOf(offered.code, storage, reader, workId));
    }
  }

  /** A Linear issue goes through the checks that Work makes. */
  async function offerLinear(key: string) {
    const signal = AbortSignal.timeout(READ_MS);
    await checkAuthority(storage, signal);
    const source = options.source;
    const targets = trackerSources(source ?? {}).flatMap(({ organizationId }) =>
      storage
        .issuesKeyed(trackerPartition(organizationId), key)
        .flatMap(({ namespace, itemId }) => {
          const workId = `issue:${organizationId}:${namespace}:${itemId}`;
          const target = source && dispatchTarget(workId, source, storage);
          return target ? [target] : [];
        }),
    );
    const [known, other] = targets;
    if (!source || !known)
      throw new RefusedCommand("not-found", unknownKeyReason(source));
    if (other)
      throw new RefusedCommand("several-issues", severalIssuesReason(source));
    if (storage.quarantine().active)
      throw new RequestRefusal("quarantine-active");
    const reader = forOperator(pullReaderOf(source));
    const target = await routedTarget(
      storage,
      source,
      known,
      reader,
      signal,
      // The operator may see every repository.
      () => undefined,
    );
    const { repository, number, issue, label } = target;
    const repo = repoName(repository);
    await boundTarget(source, target, signal);
    const obstacle = await offerObstacleAfterReading(
      storage,
      reader,
      issue.work,
      signal,
    );
    if (obstacle) throw mapDispatchRefusal(obstacle.code, obstacle.reason);
    requireDispatchHost(
      hostChoice(storage, clock.wallMs()).pick(
        repo,
        undefined,
        issue.work.workId,
      ),
    );
    await ensureFresh(storage, source, issue.source, signal);
    const { partition, target: item } = issue.source;
    if (storage.sourceItem(partition, item)?.issueKey !== key)
      throw mapDispatchRefusal("not-found");
    const { watermark } = storage.captureSourceTarget(issue.source);
    if (watermark < 1) throw mapDispatchRefusal("not-found");
    await requireStartable(target, signal);
    const base = await resolveBase(
      storage,
      source,
      repository,
      signal,
      clock.wallMs(),
      { issue, watermark },
    );
    if (base.holdLabels !== undefined)
      await storage.recordRepoHoldLabels(
        repository.repositoryId,
        base.holdLabels,
        base.holdLabelsObservedAtMs ?? clock.wallMs(),
      );
    const { baseBranch, baseSha, allowedProviders, testPostgres } = base;
    const host = requireDispatchHost(
      await choosePickupHost(
        storage,
        repo,
        issue,
        watermark,
        clock.wallMs(),
        allowedProviders,
        testPostgres,
      ),
    );
    const offerId = random(16).toString("hex");
    const terms = {
      ...pickupTerms(issue, host, {
        offerId,
        watermark,
        repo,
        number,
        baseBranch,
        baseSha,
        allowedProviders,
        testPostgres,
      }),
      checkTrackerQueue: true as const,
      byPerson: true as const,
      ...(label ? { addedLabel: label } : {}),
    };
    if (!isWorkReadable(source, issue.work.workId))
      throw mapDispatchRefusal("dependency-unavailable");
    const offered = await storage.offerWork(terms, signal);
    if (!offered.ok) {
      const { code, reason } = obstacleOf(
        offered.code,
        storage,
        reader,
        issue.work.workId,
      );
      throw mapDispatchRefusal(code, reason);
    }
    return {
      workId: issue.work.workId,
      offerId,
      hostId: host.hostId,
      title: storage.sourceItem(issue.source.partition, issue.source.target)
        ?.title,
      baseBranch,
      baseSha,
      linearPickupLabel: await labelLinear(target, true, signal),
      ...unreadIn(reader, issue.work.workId),
    };
  }

  return (issue: IssueName | LinearKey) =>
    "key" in issue
      ? inTurn(() => offerLinear(issue.key))
      : inTurn(() => offer(issue));
}

export type Dispatch = ReturnType<typeof createDispatch>;

/** Read the issue again where only its own newer list of closing pull requests
 * can tell that none closes it. */
async function readClosers(
  { storage, clock }: DispatchOptions,
  { refresher }: IssueSource,
  workId: string,
  signal: AbortSignal,
) {
  const issue = sourceItemOf(workId);
  if (issue && storage.closersDue(workId, clock.wallMs()))
    await refresher.refresh(
      { partition: issue.partition, target: issue.item },
      signal,
      "pickup",
    );
}

/** Read again each issue whose open offer waits only for that, one after the
 * other and a few in a pass. A failed read stores nothing, so the wait after
 * each, twice as long as the last, is kept here. */
export function createHeldReads(
  { storage, clock }: Pick<DispatchOptions, "storage" | "clock">,
  { refresher }: IssueSource,
) {
  const tries = new Map<string, { untilMs: number; waitMs: number }>();
  const waiting = () =>
    storage.heldDispatches().map(({ dueAtMs, ...offer }) => {
      const { untilMs = 0 } = tries.get(offer.offerId) ?? {};
      return { ...offer, dueAtMs: Math.max(dueAtMs, untilMs) };
    });
  return async (stopping: AbortSignal): Promise<number | null> => {
    const signal = AbortSignal.any([stopping, AbortSignal.timeout(READ_MS)]);
    const held = waiting();
    const open = new Set(held.map(({ offerId }) => offerId));
    for (const id of tries.keys()) if (!open.has(id)) tries.delete(id);
    const due = held.filter(({ dueAtMs }) => dueAtMs <= clock.wallMs());
    for (const { offerId, workId } of due.slice(0, HELD_READS)) {
      const issue = sourceItemOf(workId);
      if (!issue || signal.aborted) break;
      const waitMs = 2 * (tries.get(offerId)?.waitMs ?? REOFFER_RETRY_MS / 2);
      tries.set(offerId, { untilMs: clock.wallMs() + waitMs, waitMs });
      const { partition, item: target } = issue;
      const done = await refresher.confirm?.({ partition, target }, signal);
      if (done?.kind === "refreshed") tries.delete(offerId);
    }
    const next = Math.min(...waiting().map(({ dueAtMs }) => dueAtMs));
    return Number.isFinite(next) ? next : null;
  };
}

/** An explicit dispatch goes on waiting even without a pickup label. */
export async function reofferDispatches(
  options: DispatchOptions,
  source: IssueSource,
  signal: AbortSignal,
  /** Takes the work that lacks a place. */
  places: PlaceNotes = placeNotes(),
): Promise<number | null> {
  const { storage, clock, random } = options;
  async function reoffer(previous: OfferedWork) {
    const { repo, workId, target } = previous;
    if (target.targetKind !== "pickup") return;
    const repository = source.repositories.find(
      (candidate) => repoName(candidate) === repo,
    );
    if (!repository) return;
    const picked = hostChoice(storage, clock.wallMs()).pick(
      repo,
      undefined,
      workId,
      false,
      "pickup",
    );
    if (!picked.host) {
      if (picked.lacks) places[picked.lacks].push(workId);
      return;
    }
    if (!(await stillBound(storage, source, repository, workId))) return;
    await readClosers(options, source, workId, signal);
    const policy = await readProviderPolicy(source, repository, signal);
    if (policy.reason)
      return keepWorkProviderRefusal(storage, workId, policy.reason);
    const { providers: allowedProviders, testPostgres } = policy;
    if (!sameTestPostgres(testPostgres, target.testPostgres))
      return renewDispatch(
        options,
        source,
        repository,
        repo,
        workId,
        target.itemId,
        signal,
        places,
      );
    let stale = false;
    const result = await offerToHost(
      options,
      { repo, workId, allowedProviders, testPostgres },
      async (host, lifetimeMs) => {
        if (!isWorkReadable(source, workId)) return { ok: false };
        const result = await storage.reofferDispatch({
          ...host,
          previous,
          allowedProviders: allowedProviders ?? null,
          offerId: random(16).toString("hex"),
          lifetimeMs,
        });
        stale = !result.ok && result.code === "stale-evidence";
        return result;
      },
      undefined,
      places,
    );
    if (result === "provider-not-allowed")
      return keepWorkProviderRefusal(storage, workId, NO_ALLOWED_RUNNER);
    if (result === "test-postgres-unavailable" && testPostgres)
      return keepWorkProviderRefusal(
        storage,
        workId,
        noTestPostgres(testPostgres.major),
      );
    if (stale)
      await renewDispatch(
        options,
        source,
        repository,
        repo,
        workId,
        target.itemId,
        signal,
        places,
      );
  }
  let due = Infinity;
  for (const { offer, dueAtMs } of storage.declinedDispatches()) {
    if (signal.aborted) return null;
    const nowMs = clock.wallMs();
    if (dueAtMs <= nowMs) await reoffer(offer);
    due = Math.min(due, dueAtMs > nowMs ? dueAtMs : nowMs + REOFFER_RETRY_MS);
  }
  return Number.isFinite(due) ? due : null;
}

function readDispatchIssue(
  source: IssueSource,
  repository: GithubRepository,
  workId: string,
  number: string,
) {
  const [, tracker, namespace] = workId.split(":");
  if (tracker === source.forgeId)
    return issueWork(tracker, repository.repositoryId, number);
  if (!tracker || !namespace || !trackerOf(source, tracker)) return undefined;
  return trackerIssueWork(tracker, namespace, number, {
    sourceInstanceId: source.forgeId,
    repositoryId: repository.repositoryId,
  });
}

/** Rebuild an offer whose tracker facts have changed, through normal admission. */
async function renewDispatch(
  options: DispatchOptions,
  source: IssueSource,
  repository: GithubRepository,
  repo: string,
  workId: string,
  number: string,
  signal: AbortSignal,
  places: PlaceNotes,
) {
  const { storage, random } = options;
  const issue = readDispatchIssue(source, repository, workId, number);
  if (
    !issue ||
    issue.work.workId !== workId ||
    !storage.readUpToDate(issue.source)
  )
    return;
  if (!storage.offerObstacle(issue.work).ok) return;
  try {
    const [, tracker, team] = workId.split(":");
    const linear = tracker !== source.forgeId;
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]);
    const base = await source.reader.base(repository, bounded);
    const holdLabels = await resolveHoldLabels(
      storage,
      options.clock,
      source,
      repository.repositoryId,
      base,
    );
    const { watermark } = linear
      ? storage.captureSourceTarget(issue.source)
      : startable(storage, issue.source, holdLabels);
    if (
      linear &&
      (!team ||
        (await trackerOf(source, tracker)?.startOf?.(team, number, bounded)) !==
          "ready")
    )
      return;
    if (!base.ok) return;
    const { baseBranch, baseSha, allowedProviders, testPostgres } = base.value;
    const result = await offerToHost(
      options,
      { repo, workId, allowedProviders, testPostgres },
      async (host, lifetimeMs) => {
        if (!isWorkReadable(source, workId)) return { ok: false };
        return await storage.offerWork({
          ...pickupTerms(issue, host, {
            offerId: random(16).toString("hex"),
            watermark,
            repo,
            number,
            baseBranch,
            baseSha,
            allowedProviders,
            testPostgres,
          }),
          lifetimeMs,
          ...(linear ? { checkTrackerQueue: true } : {}),
        });
      },
      undefined,
      places,
    );
    if (result === "test-postgres-unavailable" && testPostgres)
      await keepWorkProviderRefusal(
        storage,
        workId,
        noTestPostgres(testPostgres.major),
      );
  } catch (error) {
    if (!(error instanceof RefusedCommand)) throw error;
  }
}

async function stillBound(
  storage: Pick<RecoveredHubStorage, "sourceItem">,
  source: IssueSource,
  repository: GithubRepository,
  workId: string,
): Promise<boolean> {
  const repo = await source.scope.check(
    repositorySubject(source, repository),
    true,
  );
  if (repo.kind !== "served") return false;
  const [, tracker, namespace] = workId.split(":");
  if (tracker === source.forgeId) return namespace === repository.repositoryId;
  const known = trackerOf(source, tracker);
  if (!known || !namespace || !isTrackerReadable(known)) return false;
  const target = dispatchTarget(workId, source, storage);
  // The labels may name another repository since the issue was dispatched.
  if (
    !target ||
    target.refusal ||
    target.repository.repositoryId !== repository.repositoryId
  )
    return false;
  const bound = await source.scope.check(
    trackerSubject(known.organizationId, namespace),
    true,
  );
  return (
    bound.kind === "served" &&
    trackerBindingMatchesRepository(
      bound.trackerBinding,
      source.forgeId,
      repository,
    )
  );
}
