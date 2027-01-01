import { observeLoopPass } from "../adapters/loop-stalls.ts";
// Scope: offer due pull request work after decisions, host reports and deadlines.
import type { AllowedProviders } from "@jig/protocol/contract";
import type { HubClock } from "../core/clock.ts";
import type { GithubRepository } from "../intake/index.ts";
import type { HostStage } from "../storage/host-stages.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { type PlaceNotes, placeNotes } from "../storage/place-waits.ts";
import type { PullOfferTerms } from "../storage/pull-offer.ts";
import {
  hostChoice,
  HOSTS_OUTDATED,
  hostFor,
  NO_ALLOWED_RUNNER,
  offerToHost,
} from "./host-choice.ts";
import {
  type InTurn,
  type IssueSource,
  repoName,
  repositorySubject,
} from "./issue-offers.ts";
import { keepWorkProviderRefusal } from "../storage/provider-refusal.ts";
import { readProviderPolicy } from "./provider-policy.ts";
import type { RetryTurns } from "./retry-turns.ts";

/** How soon a decision or a host is noticed. A look reads two numbers. */
const LOOK_MS = 1_000;
/** Time alone can end a hold, and a refused offer is made again. */
const AGAIN_MS = 60_000;

export interface PullOfferOptions {
  readonly storage: RecoveredHubStorage;
  readonly clock: Pick<HubClock, "wallMs" | "sleep">;
  readonly random: (size: number) => Buffer;
  readonly source: IssueSource | undefined;
  readonly inTurn: InTurn;
  readonly onDefect: () => void;
  /** Lets the retries that a person asked for go before automatic work. */
  readonly retries?: RetryTurns | undefined;
}

/** Which host a round or follow-up of a pull request prefers, and which one
 * comes last because it gave the newest attempt back before its agent started. */
export const hostPreference = (
  storage: Pick<RecoveredHubStorage, "lastHostOf" | "unstartedHostOf">,
  workId: string,
) => ({
  prefer: storage.lastHostOf(workId),
  avoid: storage.unstartedHostOf(workId),
});

interface PullWork {
  readonly pass: "rounds" | "followups";
  due: RecoveredHubStorage["roundsToOffer"];
  stage: (workId: string) => HostStage;
  conflictPrecheck?: (workId: string) => boolean;
  /** Reads the work again before an offer that a host has room for. False
   * makes no offer. */
  reread?: (workId: string, signal: AbortSignal) => Promise<boolean>;
  offer: (terms: PullOfferTerms) => Promise<{ readonly ok: boolean }>;
}

async function offerPull(
  options: PullOfferOptions,
  { stage, conflictPrecheck, reread, offer }: PullWork,
  { repo, repositoryId }: { repo: string; repositoryId: string },
  workId: string,
  allowedProviders: AllowedProviders | null | undefined,
  signal: AbortSignal,
  places: PlaceNotes,
) {
  const { storage, random, retries } = options;
  const needs = {
    repo,
    workId,
    allowedProviders,
    ...hostPreference(storage, workId),
    takenOver: storage.isTakenOver(workId),
    ...(conflictPrecheck?.(workId) ? { conflictPrecheck: true } : {}),
    stage: stage(workId),
  };
  const toHost = () =>
    offerToHost(
      options,
      needs,
      ({ hostId, boot, grantRevision }, lifetimeMs) =>
        offer({
          workId,
          hostId,
          boot,
          grantRevision,
          offerId: random(16).toString("hex"),
          lifetimeMs,
          ...(allowedProviders ? { allowedProviders } : {}),
        }),
      retries,
      places,
    );
  /** The read comes before the turn, which other offers wait for. A retry that
   * no host can take is noted without a read, so it keeps its place. */
  const afterRead = async (read: NonNullable<PullWork["reread"]>) => {
    if (retries?.defers(needs) || !hostFor(options, needs, retries).host)
      return toHost();
    return (await read(workId, signal)) && !signal.aborted && (await toHost());
  };
  const result = await (reread ? afterRead(reread) : toHost());
  if (result === "provider-not-allowed")
    await keepWorkProviderRefusal(storage, workId, NO_ALLOWED_RUNNER);
  if (result === "hosts-outdated")
    await keepWorkProviderRefusal(storage, workId, HOSTS_OUTDATED);
  // It can wait for another reason once a machine has its update.
  else if (
    storage.workItem(workId, [repositoryId])?.order?.baseRefusal ===
    HOSTS_OUTDATED
  )
    await keepWorkProviderRefusal(storage, workId, "");
}

/** The due work by repository. A retry that a person asked for goes first,
 * whatever its repository. */
function dueWork(
  { storage, clock, retries }: PullOfferOptions,
  source: IssueSource,
  pull: PullWork,
) {
  const served = hostChoice(storage, clock.wallMs()).servedRepositories();
  const due = source.repositories
    .filter((repository) => served.has(repoName(repository)))
    .flatMap((repository) =>
      pull
        .due(source.forgeId, repository.repositoryId)
        .map((workId) => ({ repository, workId })),
    );
  return retries?.askedFirst(due, ({ workId }) => workId) ?? due;
}

/** The provider policy of a repository, if the Hub serves it now. */
async function servedPolicy(
  source: IssueSource,
  repository: GithubRepository,
  signal: AbortSignal,
) {
  const bound = await source.scope.check(
    repositorySubject(source, repository),
    true,
    signal,
  );
  return bound.kind === "served"
    ? readProviderPolicy(source, repository, signal)
    : undefined;
}

async function offerPullWork(
  signal: AbortSignal,
  options: PullOfferOptions,
  source: IssueSource,
  pull: PullWork,
): Promise<void> {
  const { storage, retries } = options;
  retries?.begins(pull.pass);
  const policies = new Map<
    GithubRepository,
    Awaited<ReturnType<typeof servedPolicy>>
  >();
  const places = placeNotes();
  for (const { repository, workId } of dueWork(options, source, pull)) {
    if (!policies.has(repository)) {
      policies.set(repository, await servedPolicy(source, repository, signal));
      if (signal.aborted) return;
    }
    const policy = policies.get(repository);
    if (!policy) continue;
    if (policy.reason)
      await keepWorkProviderRefusal(storage, workId, policy.reason);
    else
      await offerPull(
        options,
        pull,
        {
          repo: repoName(repository),
          repositoryId: repository.repositoryId,
        },
        workId,
        policy.providers,
        signal,
        places,
      );
    // A retry whose read was cut off still waits, so the pass is not over.
    if (signal.aborted) return;
  }
  await storage.keepPlaceWaits(pull.pass, places);
  if (pull.pass === "followups") await retries?.passed("followups");
}

/** Offer due work of a pull request until the program stops. */
export function startPullOffers(
  options: PullOfferOptions,
  work: PullWork,
): AsyncDisposable | undefined {
  const { storage, clock, source, onDefect } = options;
  if (!source) return undefined;
  const stopping = new AbortController();
  const { signal } = stopping;

  async function run(from: IssueSource): Promise<void> {
    let seen: number | undefined;
    let dueAtMs = 0;
    while (!signal.aborted) {
      try {
        await observeLoopPass(work.pass, async () => {
          const changes = storage.decisions() + storage.hostsAnnounced();
          if (changes !== seen || dueAtMs <= clock.wallMs()) {
            // Not counted as a look, so this asks again in a second.
            if (options.retries?.letsFirst(work.pass)) return;
            // Read before the offers, so one made meanwhile counts as new.
            seen = changes;
            dueAtMs = clock.wallMs() + AGAIN_MS;
            await offerPullWork(signal, options, from, work);
          }
        });
      } catch {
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
