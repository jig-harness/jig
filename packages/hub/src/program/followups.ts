// Scope: the offer of the one follow-up that each merged pull request of the
// Hub's own work is owed. The storage decides whether it is due; this looks
// after every decision of the Hub, and when a host announces itself, and offers
// it to a host that may take it.
import type { HubClock } from "../core/clock.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { hostChoice, offerToHost } from "./host-choice.ts";
import {
  type InTurn,
  type IssueSource,
  repoName,
  repositorySubject,
} from "./issue-offers.ts";

/** How soon a decision or a host is noticed. A look reads two numbers. */
const LOOK_MS = 1_000;
/** Time alone can end a hold, and a refused offer is made again. */
const AGAIN_MS = 60_000;

export interface FollowupOptions {
  readonly storage: RecoveredHubStorage;
  readonly clock: Pick<HubClock, "wallMs" | "sleep">;
  readonly random: (size: number) => Buffer;
  readonly source: IssueSource | undefined;
  readonly inTurn: InTurn;
  readonly onDefect: () => void;
}

async function offerFollowups(
  signal: AbortSignal,
  options: FollowupOptions,
  source: IssueSource,
): Promise<void> {
  const { storage, clock, random } = options;
  const served = hostChoice(storage, clock.wallMs()).servedRepositories();
  for (const repository of source.repositories) {
    const repo = repoName(repository);
    if (!served.has(repo)) continue;
    const due = storage.followupsToOffer(
      source.forgeId,
      repository.repositoryId,
    );
    if (!due.length) continue;
    const bound = await source.scope.check(
      repositorySubject(source, repository),
      true,
      signal,
    );
    if (bound.kind !== "served") continue;
    for (const workId of due)
      await offerToHost(
        options,
        {
          repo,
          workId,
          prefer: storage.lastHostOf(workId),
          takenOver: storage.isTakenOver(workId),
          stage: "followup",
        },
        ({ hostId, boot, grantRevision }, lifetimeMs) =>
          storage.offerFollowup({
            workId,
            hostId,
            boot,
            grantRevision,
            offerId: random(16).toString("hex"),
            lifetimeMs,
            pickupLabel: source.pickupLabel,
          }),
      );
  }
}

/** Offer follow-ups until the program stops. */
export function startFollowups(
  options: FollowupOptions,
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
        const changes = storage.decisions() + storage.hostsAnnounced();
        if (changes !== seen || dueAtMs <= clock.wallMs()) {
          // Read before the offers, so one made meanwhile counts as new.
          seen = changes;
          dueAtMs = clock.wallMs() + AGAIN_MS;
          await offerFollowups(signal, options, from);
        }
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
