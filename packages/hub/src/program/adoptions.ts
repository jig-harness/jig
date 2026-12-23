import { observeLoopPass } from "../adapters/loop-stalls.ts";
// Scope: taking over the open pull requests of the authors that the
// configuration lists, once they need work. The storage decides, with the same
// checks as for one that a person names. A healthy one stays as it is.
import type { HubClock } from "../core/clock.ts";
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
    "decisions" | "pullsInRepair" | "pullsToAdopt" | "quarantine"
  >;
  readonly clock: Pick<HubClock, "wallMs" | "sleep">;
  readonly source: IssueSource | undefined;
  readonly takeOver: TakeOver;
  /** What became of a pull request. A refusal is told when its reason changes. */
  readonly onAnswer: (workId: string, refused?: RefusedCommand) => void;
  readonly onDefect: () => void;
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

  return async (stopping: AbortSignal): Promise<void> => {
    if (!source || storage.quarantine().active) return;
    const { forgeId, repositories } = source;
    const inRepair = repositories.map(({ repositoryId }) =>
      storage.pullsInRepair(forgeId, repositoryId),
    );
    // A refused one uses up a place in this look, since it was read as well.
    let room = MAX_IN_REPAIR - inRepair.reduce((sum, count) => sum + count, 0);
    for (const repository of repositories) {
      const { takeOverAuthors: authors = [] } = repository;
      const repo = repoName(repository);
      const due = authors.length ? dueOf(repository, authors) : [];
      for (const { number, workId } of due) {
        if (stopping.aborted || room <= 0) return;
        room -= 1;
        const request = { repo, number: String(number), actor: ACTOR, authors };
        await adopt(workId, request, stopping);
      }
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
        const decisions = storage.decisions();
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
