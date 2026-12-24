import { observeLoopPass } from "../adapters/loop-stalls.ts";
// Scope: offer due pull request work after decisions, host reports and deadlines.
import type { AllowedProviders } from "@jig/protocol/contract";
import type { HubClock } from "../core/clock.ts";
import type { HostStage } from "../storage/host-stages.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { PullOfferTerms } from "../storage/pull-offer.ts";
import {
  hostChoice,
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
  /** Reads the work again before an offer that a host has room for. False
   * makes no offer. */
  reread?: (workId: string, signal: AbortSignal) => Promise<boolean>;
  offer: (terms: PullOfferTerms) => Promise<{ readonly ok: boolean }>;
}

async function offerPull(
  options: PullOfferOptions,
  { stage, reread, offer }: PullWork,
  repo: string,
  workId: string,
  allowedProviders: AllowedProviders | null | undefined,
  signal: AbortSignal,
) {
  const { storage, clock, random } = options;
  const wanted = {
    repo,
    workId,
    allowedProviders,
    ...hostPreference(storage, workId),
    takenOver: storage.isTakenOver(workId),
    stage: stage(workId),
  };
  const toHost = () =>
    offerToHost(
      options,
      wanted,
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
    );
  /** The read comes before the turn, which other offers wait for. */
  const afterRead = async (read: NonNullable<PullWork["reread"]>) => {
    const chosen = hostFor(hostChoice(storage, clock.wallMs()), wanted);
    if (!chosen.host) return chosen.why;
    return (await read(workId, signal)) && !signal.aborted && (await toHost());
  };
  const result = await (reread ? afterRead(reread) : toHost());
  if (result === "provider-not-allowed")
    await keepWorkProviderRefusal(storage, workId, NO_ALLOWED_RUNNER);
}

async function offerPullWork(
  signal: AbortSignal,
  options: PullOfferOptions,
  source: IssueSource,
  pull: PullWork,
): Promise<void> {
  const { storage, clock } = options;
  const served = hostChoice(storage, clock.wallMs()).servedRepositories();
  for (const repository of source.repositories) {
    const repo = repoName(repository);
    if (!served.has(repo)) continue;
    const work = pull.due(source.forgeId, repository.repositoryId);
    if (!work.length) continue;
    const bound = await source.scope.check(
      repositorySubject(source, repository),
      true,
      signal,
    );
    if (bound.kind !== "served") continue;
    const policy = await readProviderPolicy(source, repository, signal);
    if (signal.aborted) return;
    for (const workId of work)
      if (policy.reason)
        await keepWorkProviderRefusal(storage, workId, policy.reason);
      else
        await offerPull(options, pull, repo, workId, policy.providers, signal);
  }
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
