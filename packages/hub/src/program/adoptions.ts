import { observeLoopPass } from "../adapters/loop-stalls.ts";
// Scope: taking over the open pull requests of the authors that the
// configuration lists, once they need work. The storage decides, with the same
// checks as for one that a person names. A healthy one stays as it is.
import type { HubClock } from "../core/clock.ts";
import type { BoundedLogger } from "../core/logger.ts";
import type { GithubRepository } from "../intake/index.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { repoPartition } from "../storage/records.ts";
import { RefusedCommand } from "./administration-input.ts";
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

export interface AdoptionOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    | "decisions"
    | "hostsAnnounced"
    | "observeRepairPlaces"
    | "pullsHoldingPlaces"
    | "pullsToAdopt"
    | "quarantine"
  >;
  readonly clock: Pick<HubClock, "wallMs" | "sleep">;
  readonly source: IssueSource | undefined;
  readonly takeOver: TakeOver;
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

/** Look at the listed authors' pull requests of every repository once. */
export function createAdoptions({
  storage,
  clock,
  source,
  takeOver,
  onAnswer,
}: Omit<AdoptionOptions, "onDefect">) {
  const refusals = new Map<string, { code: string; againAtMs: number }>();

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

  return async (stopping: AbortSignal): Promise<void> => {
    if (!source || storage.quarantine().active) return;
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
  };
}

/** Take over what needs work until the program stops. */
export function startAdoptions(
  options: AdoptionOptions,
): AsyncDisposable | undefined {
  const { storage, clock, source, onDefect } = options;
  if (!source?.repositories.some((one) => one.takeOverAuthors?.length))
    return undefined;
  const stopping = new AbortController();
  const { signal } = stopping;
  const look = createAdoptions(options);

  async function run(): Promise<void> {
    let seen: number | undefined;
    let dueAtMs = 0;
    while (!signal.aborted) {
      await observeLoopPass("adoptions", async () => {
        const decisions = storage.decisions() + storage.hostsAnnounced();
        if (decisions !== seen || dueAtMs <= clock.wallMs()) {
          seen = decisions;
          dueAtMs = clock.wallMs() + AGAIN_MS;
          await look(signal).catch(onDefect);
        }
      });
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
