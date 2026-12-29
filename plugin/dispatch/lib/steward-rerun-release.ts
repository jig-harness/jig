/** Adapt the release need's current tag and tracker item to the shared rerun guard. */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import { readRoomMs, type ApplyState } from "./actions/launch.ts";
import { currentUntaggedRelease, taggedReleases } from "./release-gates.ts";
import { releaseNeeds, releasePolicyOf } from "./release-needs.ts";
import { boundAt } from "./sources/bounded.ts";
import { stewardMayRerunRelease } from "./steward-release-evidence.ts";
import {
  releaseCheckHistory,
  STEWARD_RELEASE_HISTORY_READS,
} from "./steward-evidence-forge.ts";
import { takeStewardForgeReads } from "./steward-evidence.ts";
import type { RerunForge } from "./steward-rerun.ts";
import type { RepoObservation } from "./tick-observe.ts";

export function releaseRerunTarget(
  state: ApplyState,
  observation: RepoObservation,
  _record: number,
  tag: string,
):
  | {
      item: string;
      forge: Pick<RerunForge, "history" | "comment" | "recheckRelease">;
    }
  | { pending: "tracker-unavailable" }
  | { refused: string } {
  const { repo, values } = observation.opened;
  const need = () =>
    releaseNeeds(repo.slug, state.root).find((row) => row.tag === tag);
  const tracker = observation.tracked.tracker;
  const current = need();
  const policy = releasePolicyOf(values);
  const eligible = (row: typeof current) =>
    row !== undefined && stewardMayRerunRelease(row, policy);
  // A temporarily unavailable tracker is not a release-policy decision. Leave
  // the proposal pending so the next steward tick can retry it. The remaining
  // cases are durable changes to the release target and must be refused.
  if (tracker === null) return { pending: "tracker-unavailable" };
  if (current === undefined)
    return { refused: "the release need no longer exists" };
  if (current.item === null)
    return { refused: "the release need no longer has a tracker item" };
  if (!eligible(current))
    return {
      refused: "the release is no longer eligible for an automatic rerun",
    };
  const item = current.item;
  const room = () => readRoomMs(state);
  const takeReads = (count: number) =>
    takeStewardForgeReads(observation, count);
  async function head(
    final = false,
  ): Promise<Outcome<string | null, "unreadable"> | null> {
    const latest = need();
    if (latest === undefined || !eligible(latest) || latest.item !== item)
      return ok(null);
    const budget = room();
    if (budget !== null && budget < 1_000) return null;
    const bound = boundAt(currentMs() + Math.min(budget ?? 60_000, 60_000));
    const read = await currentUntaggedRelease(repo, tag, bound, takeReads);
    if (!read.ok)
      return { ok: false, failure: { ...read.failure, code: "unreadable" } };
    if (read.value === null) return ok(null);
    if (final) {
      if (!takeReads(1)) return null;
      const tags = await taggedReleases(repo, [tag], bound);
      if (!tags.ok)
        return { ok: false, failure: { ...tags.failure, code: "unreadable" } };
      const finalNeed = need();
      if (
        tags.value.has(tag) ||
        finalNeed === undefined ||
        !eligible(finalNeed) ||
        finalNeed.item !== item
      )
        return ok(null);
    }
    return ok(read.value.sha);
  }
  return {
    item,
    forge: {
      async history() {
        const commit = await head();
        if (commit === null || !commit.ok) return commit;
        if (commit.value === null) return ok(null);
        if (!takeReads(STEWARD_RELEASE_HISTORY_READS)) return null;
        return releaseCheckHistory(commit.value, observation, room);
      },
      recheckRelease: () => head(true),
      async comment(body) {
        const timeout = Math.min(10_000, room() ?? 10_000);
        if (timeout < 1)
          return failed(
            "refused",
            "the tick ran out of time posting the release comment",
          );
        try {
          await tracker.postComment(item, body, AbortSignal.timeout(timeout));
          return ok(undefined);
        } catch (cause) {
          return failed(
            "refused",
            "the release tracker comment could not be posted",
            cause,
          );
        }
      },
    },
  };
}
