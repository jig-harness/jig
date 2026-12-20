// Scope: the offer of the one follow-up that each merged pull request of the
// Hub's own work is owed. The storage decides whether it is due; this looks
// after every decision of the Hub and offers it to the one host.
import type { HubClock } from "../core/clock.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import {
  grantedHosts,
  type InTurn,
  type IssueSource,
  OFFER_MS,
  repoName,
  repositorySubject,
} from "./issue-offers.ts";

/** How soon a decision is noticed. A look reads one number. */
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
  { storage, clock, random, inTurn }: FollowupOptions,
  source: IssueSource,
): Promise<void> {
  const [host, ...others] = grantedHosts(storage.enrollments(), clock.wallMs());
  // With several hosts nobody has said which one follows up.
  if (!host || others.length > 0) return;
  for (const repository of source.repositories) {
    if (!host.scope.repositories.includes(repoName(repository))) continue;
    const due = storage.followupsToOffer(
      source.forgeId,
      repository.repositoryId,
    );
    if (!due.length) continue;
    const bound = await source.scope.check(
      repositorySubject(source, repository),
    );
    if (bound.kind !== "served") continue;
    for (const workId of due)
      await inTurn(() =>
        storage.offerFollowup({
          workId,
          hostId: host.hostId,
          boot: host.boot,
          grantRevision: host.grantRevision,
          offerId: random(16).toString("hex"),
          lifetimeMs: OFFER_MS,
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
        const decisions = storage.decisions();
        if (decisions !== seen || dueAtMs <= clock.wallMs()) {
          // Read before the offers, so one made meanwhile counts as new.
          seen = decisions;
          dueAtMs = clock.wallMs() + AGAIN_MS;
          await offerFollowups(options, from);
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
