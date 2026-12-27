// Scope: taking over listed authors' pull requests when they need repair or
// when a merge needs follow-up. Storage decides from the governed source read.
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import { observeLoopPass } from "../adapters/loop-stalls.ts";
import type { HubClock } from "../core/clock.ts";
import type { BoundedLogger } from "../core/logger.ts";
import type {
  GithubReader,
  GithubRepository,
  SourceRefresher,
} from "../intake/index.ts";
import type { FollowupThreads } from "../intake/github-followup-threads.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { RequestRefusal } from "../server/refusal.ts";
import { ENDS_PASS } from "../intake/issue-listing.ts";
import type { RefreshResult } from "../intake/refresh.ts";
import type { TrackerKeys } from "../storage/awaited-issue.ts";
import { MERGE_LOOKBACK_MS } from "../storage/merge-author-policy.ts";
import { pullItem } from "../storage/source-facts.ts";
import type { SourceTarget } from "../storage/source-model.ts";
import { repoPartition } from "../storage/records.ts";
import { sourceItemOf } from "../storage/work-id.ts";
import { RefusedCommand } from "./administration-input.ts";
import { createAwaitedIssues, trackerKeysFor } from "./awaited-issues.ts";
import { type IssueSource, repoName } from "./issue-offers.ts";
import type { TakeOver, TakeOverRequest } from "./take-over.ts";

/** Who the record names, since no person asked for it. */
const ACTOR = "configured-author";
/** How soon a decision is noticed. A look reads one number. */
const LOOK_MS = 1_000;
/** Time alone can end what stood against it. */
const AGAIN_MS = 60_000;
/** While this many pull requests that were taken over are under repair, no
 * author's is added. A base branch that breaks many at once then
 * leaves slots, budgets and GitHub requests for other work. */
const MAX_IN_REPAIR = 3;
/** A pull request that was refused is judged again after this long. */
const REFUSED_MS = 600_000;
const MERGE_POLL_MS = 300_000;
/** At most this many waiting pull requests are told in one look, far below the
 * log's queue, so a burst cannot push out records it has yet to write. The
 * rest are told in the looks after. */
const FULL_TOLD_PER_LOOK = 100;

/** Whether the Hub reads a pull request whole because of who opened it. */
export const byListedAuthor =
  (
    github: { readonly repositories: readonly GithubRepository[] } | undefined,
    storage: Pick<RecoveredHubStorage, "isByAuthor">,
  ) =>
  (workId: string): boolean => {
    const [, forgeId = "", id = "", number] = workId.split(":");
    const authors = github?.repositories.find(
      ({ repositoryId }) => repositoryId === id,
    )?.takeOverAuthors;
    return (
      !!authors?.length &&
      storage.isByAuthor(repoPartition(forgeId, id), Number(number), authors)
    );
  };

const MAX_WAIT_MS = 24 * 60 * 60_000;
const UNKNOWN_WAIT_MS = 30_000;

/** The refusal of evidence that could not be read, which says nothing of whether
 * it changed. It names the cause, and always how long to wait. A new host waits
 * by the time; hosts up to release 44 look only at `not-found` so they stay up
 * (any other refusal before a launch ends their process and the agents beside
 * it). For an unread taken-over merge, the coverage gap still keeps the Hub
 * from admitting the launch. */
const unreadEvidence = (
  what: string,
  cause: string,
  holdUntilAtMs: number | null,
  nowMs: number,
) =>
  new RequestRefusal(
    "not-found",
    holdUntilAtMs === null
      ? UNKNOWN_WAIT_MS
      : Math.min(MAX_WAIT_MS, Math.max(0, Math.ceil(holdUntilAtMs - nowMs))),
    undefined,
    `The Hub could not read ${what}: ${cause}`,
  );

export type FollowupThreadsRead = (
  ...asked: Parameters<GithubReader["followupThreads"]>
) => Promise<FollowupThreads | undefined>;

/** The host requests merge threads before launch, and again before it takes a
 * finished result. Recheck a newly adopted merge and its linked issue then, in
 * case the Hub missed a hold label or follow-up marker. Evidence that changed
 * is a `stale-revision`; evidence that could not be read is not. */
export function verifiedFollowupThreads(
  storage: Pick<RecoveredHubStorage, "adoptedFollowupSource">,
  refresher: Pick<SourceRefresher, "refresh">,
  forgeId: string,
  read: GithubReader["followupThreads"] | undefined,
  nowMs: () => number,
): FollowupThreadsRead | undefined {
  if (!read) return undefined;
  return async (repositoryId, number, mergeSha, signal) => {
    const source = () =>
      storage.adoptedFollowupSource(forgeId, repositoryId, number, mergeSha);
    const adopted = source();
    if (adopted) {
      const result = await readAdoptedMerge(
        { forgeId, refresher },
        repositoryId,
        number,
        adopted,
        signal,
      );
      if (result.kind === "unread" || result.kind === "refused")
        throw unreadEvidence(
          "the merge and its issue",
          result.kind === "unread" ? result.reason : result.code,
          result.kind === "unread" ? result.holdUntilAtMs : null,
          nowMs(),
        );
      if (result.kind === "absent" || source()?.blocked !== false)
        throw new RequestRefusal("stale-revision");
    }
    const threads = await read(repositoryId, number, mergeSha, signal);
    if (!threads.ok) {
      const { code, holdUntilAtMs } = threads.failure;
      throw unreadEvidence("the review threads", code, holdUntilAtMs, nowMs());
    }
    if (threads.value === "other-merge")
      throw new RequestRefusal("stale-revision");
    return threads.value;
  };
}

/** Read an adopted merge and its linked issue again. An offer or a launch waits
 * on these reads, so they use the reserved share. */
async function readAdoptedMerge(
  from: Pick<IssueSource, "forgeId"> & {
    readonly refresher: Pick<SourceRefresher, "refresh">;
  },
  repositoryId: string,
  number: number,
  { partition, target, issue }: SourceTarget & { readonly issue: string },
  signal: AbortSignal | undefined,
): Promise<RefreshResult> {
  const merge = await from.refresher.refresh(
    { partition, target },
    signal,
    "pickup",
  );
  return merge.kind === "refreshed"
    ? await readLinkedIssue(from, repositoryId, number, issue, signal, "pickup")
    : merge;
}

/** Whether the follow-up of a merge may be offered as far as a new read goes.
 * Nobody tells the Hub of every label, so it reads an adopted merge again right
 * before the offer, and the storage decides on what that read kept. A merge
 * whose offer was refused is read again only after a while. */
export function freshMergeForOffer(
  storage: Pick<RecoveredHubStorage, "adoptedMergeSource">,
  clock: Pick<HubClock, "wallMs">,
  source: Pick<IssueSource, "forgeId" | "refresher">,
) {
  const readAtMs = new Map<string, number>();
  return async (workId: string, signal: AbortSignal): Promise<boolean> => {
    const adopted = storage.adoptedMergeSource(workId);
    if (!adopted) return true;
    const nowMs = clock.wallMs();
    for (const [known, atMs] of readAtMs)
      if (atMs + AGAIN_MS <= nowMs) readAtMs.delete(known);
    if (readAtMs.has(workId)) return false;
    readAtMs.set(workId, nowMs);
    const [, , repositoryId = "", number] = workId.split(":");
    const { kind } = await readAdoptedMerge(
      source,
      repositoryId,
      Number(number),
      adopted,
      signal,
    );
    return kind === "refreshed";
  };
}

async function managedBase(
  { reader }: IssueSource,
  repository: GithubRepository,
  signal: AbortSignal,
) {
  const known =
    repository.baseBranch ?? reader.knownBase?.(repository)?.baseBranch;
  if (known !== undefined) return known;
  const result = await reader.base(repository, signal);
  return result.ok ? result.value.baseBranch : undefined;
}

async function readLinkedIssue(
  {
    forgeId,
    refresher,
  }: {
    readonly forgeId: string;
    readonly refresher: Pick<SourceRefresher, "refresh">;
  },
  repositoryId: string,
  number: number,
  issue: string,
  signal: AbortSignal | undefined,
  priority?: "pickup",
): Promise<RefreshResult> {
  if (issue === `issue:${forgeId}:${repositoryId}:${number}`)
    return { kind: "refreshed" };
  const linked = sourceItemOf(issue);
  if (!linked) return { kind: "absent" };
  return await refresher.refresh(
    { partition: linked.partition, target: linked.item },
    signal,
    priority,
  );
}

/** Work reads the same repository-specific key knowledge that adoption uses. */
export function adoptionTrackers(source: IssueSource | undefined) {
  const teamKeys = new Map<string, TrackerKeys>();
  return {
    options: { source, teamKeys },
    repositories: (native: readonly BoundRepository[]): BoundRepository[] =>
      native.map((repository) =>
        repository.trackerWork
          ? {
              ...repository,
              trackerKeys: () =>
                trackerKeysFor(source, repository.repositoryId, teamKeys),
            }
          : repository,
      ),
  };
}

export interface AdoptionOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    | "decisions"
    | "hostsAnnounced"
    | "observeRepairPlaces"
    | "pullsHoldingPlaces"
    | "pullsToAdopt"
    | "quarantine"
    | "configureMergeAuthors"
    | "mergeAuthors"
    | "mergedPullsToAdopt"
    | "mergesAwaitingIssue"
    | "adoptMergedPull"
    | "listedMergeNeedsRead"
  >;
  readonly clock: Pick<HubClock, "wallMs" | "sleep">;
  readonly source: IssueSource | undefined;
  readonly takeOver: TakeOver;
  /** The latest prefixes reported by each team, also read by the Work view. */
  readonly teamKeys?: Map<string, TrackerKeys>;
  /** What became of a pull request. A refusal is told when its reason changes,
   * and one because the repair places are full names the pull requests that
   * hold them. */
  readonly onAnswer: (
    workId: string,
    refused?: RefusedCommand,
    holders?: readonly string[],
  ) => void;
  readonly onDefect: () => void;
}

export const ADOPTION_LOG_EVENTS = {
  "hub.pull-taken-over": { workId: "pull-id" },
  "hub.pull-not-taken-over": {
    workId: "pull-id",
    code: "identifier",
    holder1: "pull-id",
    holder2: "pull-id",
    holder3: "pull-id",
  },
} as const;

export function logAdoption(
  logger: Pick<BoundedLogger, "log">,
): AdoptionOptions["onAnswer"] {
  return (workId, refused, holders) =>
    logger.log({
      level: refused ? "warn" : "info",
      event: refused ? "hub.pull-not-taken-over" : "hub.pull-taken-over",
      fields: {
        workId,
        ...(refused ? { code: refused.code } : {}),
        ...Object.fromEntries(
          (holders ?? [])
            .slice(0, MAX_IN_REPAIR)
            .map((id, index) => [`holder${index + 1}`, id]),
        ),
      },
    });
}

async function countRepairHolders(
  { forgeId, repositories }: IssueSource,
  storage: Pick<RecoveredHubStorage, "observeRepairPlaces">,
  stopping: AbortSignal,
) {
  let count = 0;
  for (const { repositoryId } of repositories) {
    if (stopping.aborted) break;
    count += (await storage.observeRepairPlaces(forgeId, repositoryId)).length;
  }
  return count;
}

/** Look at the listed authors' pull requests of every repository once. The look
 * says whether the configured authors are on record, which a quarantine delays. */
export function createAdoptions({
  storage,
  clock,
  source,
  takeOver,
  onAnswer,
  teamKeys = new Map(),
}: Omit<AdoptionOptions, "onDefect">) {
  const refusals = new Map<string, { code: string; againAtMs: number }>();
  const scans = new Map<string, { cursor: string | null; dueAtMs: number }>();
  const awaited = createAwaitedIssues(
    storage,
    clock.wallMs,
    onAnswer,
    teamKeys,
  );
  let configured = false;

  async function configure() {
    if (configured) return;
    const authors = new Map<string, readonly string[]>();
    for (const repository of source?.repositories ?? []) {
      if (source && repository.takeOverAuthors?.length)
        authors.set(
          repoPartition(source.forgeId, repository.repositoryId),
          repository.takeOverAuthors,
        );
    }
    const result = await storage.configureMergeAuthors(authors);
    if (!result.ok)
      throw new RefusedCommand(
        result.code,
        "Cannot record the configured authors",
      );
    configured = true;
  }

  async function readListedMerges(
    source: IssueSource,
    repositoryId: string,
    pulls: readonly { readonly number: number; readonly updatedAtMs: number }[],
    baseBranch: string,
    signal: AbortSignal,
  ): Promise<number | null | undefined> {
    const { forgeId, refresher } = source;
    const partition = repoPartition(forgeId, repositoryId);
    for (const { number, updatedAtMs } of pulls) {
      if (signal.aborted) return null;
      if (
        !storage.listedMergeNeedsRead(
          forgeId,
          repositoryId,
          number,
          updatedAtMs,
          baseBranch,
          awaited.trackerKeys(source, repositoryId),
        )
      )
        continue;
      const result = await refresher.refresh(
        { partition, target: pullItem(number) },
        signal,
      );
      if (result.kind === "refused") return null;
      if (result.kind === "unread" && ENDS_PASS.includes(result.reason))
        return result.holdUntilAtMs;
    }
    return undefined;
  }

  async function discoverMerges(
    source: IssueSource,
    repository: GithubRepository,
    baseBranch: string,
    enabled: Readonly<Record<string, number>>,
    signal: AbortSignal,
  ) {
    const { forgeId, reader } = source;
    const { repositoryId } = repository;
    const partition = repoPartition(forgeId, repositoryId);
    const now = clock.wallMs();
    const since = Math.max(
      now - MERGE_LOOKBACK_MS,
      Math.min(...Object.values(enabled)),
    );
    const scan = scans.get(partition);
    if ((scan && scan.dueAtMs > now) || !reader.mergedPulls) return;
    const cursor = scan?.cursor ?? null;
    const schedule = (next: string | null, dueAtMs: number) =>
      scans.set(partition, { cursor: next, dueAtMs });
    schedule(cursor, now + MERGE_POLL_MS);
    const page = await reader.mergedPulls(
      repositoryId,
      cursor,
      since,
      enabled,
      signal,
    );
    if (!page.ok) {
      // If the source retired this cursor, begin again at the newest page.
      schedule(
        null,
        Math.max(now + MERGE_POLL_MS, page.failure.holdUntilAtMs ?? 0),
      );
      return;
    }
    const hold = await readListedMerges(
      source,
      repositoryId,
      page.value.pulls,
      baseBranch,
      signal,
    );
    if (hold !== undefined) {
      schedule(cursor, Math.max(now + MERGE_POLL_MS, hold ?? 0));
      return;
    }
    schedule(
      page.value.next,
      now + (page.value.next === null ? MERGE_POLL_MS : AGAIN_MS),
    );
  }

  async function adoptMerges(
    source: IssueSource,
    repository: GithubRepository,
    signal: AbortSignal,
  ) {
    const { forgeId } = source;
    const { repositoryId } = repository;
    const enabled = storage.mergeAuthors(repoPartition(forgeId, repositoryId));
    if (!Object.keys(enabled).length) return;
    const baseBranch = await managedBase(source, repository, signal);
    if (baseBranch === undefined) return;
    await discoverMerges(source, repository, baseBranch, enabled, signal);
    await awaited.settle(source, repositoryId, baseBranch, signal);
    const trackerKeys = awaited.trackerKeys(source, repositoryId);
    const candidates = storage.mergedPullsToAdopt(
      forgeId,
      repositoryId,
      baseBranch,
      trackerKeys,
    );
    if (!candidates.length || signal.aborted) return;
    const repo = repoName(repository);
    for (const { number, issue } of candidates) {
      if (signal.aborted) return;
      const linked = await readLinkedIssue(
        source,
        repositoryId,
        number,
        issue,
        signal,
      );
      if (linked.kind !== "refreshed") continue;
      const result = await storage.adoptMergedPull({
        forgeId,
        repositoryId,
        repo,
        number,
        baseBranch,
        checkedIssue: issue,
        trackerKeys,
      });
      if (result.ok && result.changed)
        onAnswer(`pull:${forgeId}:${repositoryId}:${number}`);
    }
  }

  /** The pull requests to take over now. One that no longer needs it leaves
   * its refusal behind. */
  function dueOf(repository: GithubRepository, authors: readonly string[]) {
    const { repositoryId } = repository;
    const prefix = `pull:${source?.forgeId}:${repositoryId}:`;
    const found = storage
      .pullsToAdopt(
        source?.forgeId ?? "",
        repositoryId,
        repoName(repository),
        authors,
      )
      .map((number) => ({ number, workId: `${prefix}${number}` }));
    const needed = new Set(found.map(({ workId }) => workId));
    const nowMs = clock.wallMs();
    for (const [workId, { againAtMs }] of refusals)
      if (
        workId.startsWith(prefix) &&
        !needed.has(workId) &&
        againAtMs <= nowMs
      )
        refusals.delete(workId);
    return found.filter(
      ({ workId }) => (refusals.get(workId)?.againAtMs ?? 0) <= nowMs,
    );
  }

  async function adopt(
    workId: string,
    request: TakeOverRequest,
    stopping: AbortSignal,
  ) {
    try {
      const { recorded } = await takeOver(request, stopping);
      refusals.delete(workId);
      if (recorded) onAnswer(workId);
    } catch (error) {
      if (!(error instanceof RefusedCommand)) throw error;
      if (stopping.aborted) return;
      const { code } = error;
      if (refusals.get(workId)?.code !== code) onAnswer(workId, error);
      refusals.set(workId, { code, againAtMs: clock.wallMs() + REFUSED_MS });
    }
  }

  /** For each due pull request that waits on full repair places, the holder
   * set last told, so each is logged once per change. */
  const full = new Map<string, string>();

  /** Tell every waiting pull request whose holders changed. A look cut short
   * forgets none it did not reach. */
  function reportFull(
    { forgeId, repositories }: IssueSource,
    blocked: readonly string[],
    whole: boolean,
  ) {
    // A look cut short before it blocked any pull learned nothing to forget.
    if (!whole && !blocked.length) return;
    // Those adopted in this look may hold the places that stopped it.
    const after = blocked.length
      ? repositories.flatMap(({ repositoryId }) =>
          storage.pullsHoldingPlaces(forgeId, repositoryId),
        )
      : [];
    const holderIds = after
      .map(({ workId }) => workId)
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    if (holderIds.length < MAX_IN_REPAIR) {
      full.clear();
      return;
    }
    const key = holderIds.join(",");
    let told = 0;
    for (const workId of blocked) {
      if (full.get(workId) === key) continue;
      if (told === FULL_TOLD_PER_LOOK) break;
      told += 1;
      full.set(workId, key);
      onAnswer(
        workId,
        new RefusedCommand(
          "repair-full",
          `${MAX_IN_REPAIR} pull requests that were taken over are under repair`,
        ),
        holderIds,
      );
    }
    if (!whole) return;
    const waiting = new Set(blocked);
    for (const workId of full.keys())
      if (!waiting.has(workId)) full.delete(workId);
  }

  async function adoptRepairs(source: IssueSource, stopping: AbortSignal) {
    const { repositories } = source;
    let room =
      MAX_IN_REPAIR - (await countRepairHolders(source, storage, stopping));
    // A refused one uses up a place in this look, since it was read as well.
    const blocked: string[] = [];
    let whole = false;
    try {
      for (const repository of repositories) {
        const { takeOverAuthors: authors = [] } = repository;
        const repo = repoName(repository);
        const due = authors.length ? dueOf(repository, authors) : [];
        for (const { number, workId } of due) {
          if (stopping.aborted) return;
          if (room <= 0) {
            blocked.push(workId);
            continue;
          }
          room -= 1;
          const request = {
            repo,
            number: String(number),
            actor: ACTOR,
            authors,
          };
          await adopt(workId, request, stopping);
        }
      }
      whole = true;
    } finally {
      // A later repository that fails still lets those blocked before be told.
      if (!stopping.aborted) reportFull(source, blocked, whole);
    }
  }

  return async (stopping: AbortSignal): Promise<boolean> => {
    if (storage.quarantine().active) return false;
    await configure();
    if (!source) return true;
    await adoptRepairs(source, stopping);
    for (const repository of source.repositories)
      if (!stopping.aborted && repository.takeOverAuthors?.length)
        await adoptMerges(source, repository, stopping);
    return true;
  };
}

/** Take over what needs work until the program stops. */
export function startAdoptions(options: AdoptionOptions): AsyncDisposable {
  const { storage, clock, source, onDefect } = options;
  const hasAuthors = source?.repositories.some(
    (one) => one.takeOverAuthors?.length,
  );
  const stopping = new AbortController();
  const { signal } = stopping;
  const look = createAdoptions(options);

  async function run(): Promise<void> {
    let seen: number | undefined;
    let dueAtMs = 0;
    while (!signal.aborted) {
      const pass = await observeLoopPass("adoptions", async () => {
        const decisions = storage.decisions() + storage.hostsAnnounced();
        if (decisions === seen && dueAtMs > clock.wallMs()) return false;
        seen = decisions;
        dueAtMs = clock.wallMs() + AGAIN_MS;
        let recorded = false;
        try {
          recorded = await look(signal);
        } catch {
          onDefect();
        }
        // An empty list ends earlier eligibility, so it is recorded first.
        return recorded && !hasAuthors;
      });
      if (pass) return;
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
