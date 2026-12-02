/** Bounded readings of failed workflow runs and check history for untagged releases. */
import { failed, ok } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import {
  currentUntaggedRelease,
  readFailedReleaseRuns,
} from "./release-gates.ts";
import {
  releaseNeeds,
  releasePolicyOf,
  type ReleaseNeed,
} from "./release-needs.ts";
import { boundAt } from "./sources/bounded.ts";
import {
  releaseCheckHistory,
  STEWARD_RELEASE_HISTORY_READS,
  type CommitChecks,
} from "./steward-evidence-forge.ts";
import type { EvidenceRead, EvidenceRoom } from "./steward-evidence-git.ts";
import { takeStewardForgeReads } from "./steward-evidence.ts";
import type { RepoObservation } from "./tick-observe.ts";
import { lowBudget } from "./tick-reads.ts";

export interface StewardReleaseEvidence {
  target: string;
  tag: string;
  item: string;
  eligible: boolean;
  checkRuns: EvidenceRead<{
    head: string;
    runs: number[];
    history: EvidenceRead<CommitChecks>;
  }>;
}

/** A person holding the release or creating its tag keeps authority over its checks. */
export function stewardMayRerunRelease(
  need: ReleaseNeed,
  personTags: boolean,
): boolean {
  return (
    !personTags &&
    need.taken_as === null &&
    need.plan_state !== "manual" &&
    need.plan_state !== "imported"
  );
}

const noRoom = () =>
  failed("unreadable", "the tick budget has no room for release evidence");

async function releaseChecks(
  tag: string,
  observation: RepoObservation,
  room: EvidenceRoom,
): Promise<StewardReleaseEvidence["checkRuns"]> {
  const left = room();
  if (left !== null && left < 1000) return noRoom();
  if (
    observation.forgeBudget !== undefined &&
    lowBudget(observation.forgeBudget)
  )
    return failed(
      "unreadable",
      "the forge budget is low; optional steward reads are skipped",
    );
  const bound = boundAt(left === null ? undefined : currentMs() + left);
  const { repo } = observation.opened;
  const takeReads = (count: number) =>
    takeStewardForgeReads(observation, count);
  const release = await currentUntaggedRelease(repo, tag, bound, takeReads);
  if (!release.ok)
    return { ok: false, failure: { ...release.failure, code: "unreadable" } };
  if (release.value === null)
    return failed("unreadable", "the release already has its tag");
  const { sha } = release.value;
  const runs = await readFailedReleaseRuns(
    repo,
    release.value,
    bound,
    takeReads,
  );
  if (!runs.ok)
    return { ok: false, failure: { ...runs.failure, code: "unreadable" } };
  const history =
    runs.value.length === 0
      ? failed(
          "unreadable",
          "there are no failed release runs whose history is needed",
        )
      : takeReads(STEWARD_RELEASE_HISTORY_READS)
        ? await releaseCheckHistory(sha, observation, room)
        : noRoom();
  return ok({ head: sha, runs: runs.value, history });
}

export async function collectStewardReleaseEvidence(
  observation: RepoObservation,
  room: EvidenceRoom,
  root?: string,
): Promise<StewardReleaseEvidence[]> {
  const { repo, values } = observation.opened;
  const personTags = releasePolicyOf(values).personTags;
  const results: StewardReleaseEvidence[] = [];
  for (const need of releaseNeeds(repo.slug, root)) {
    if (need.item === null) continue;
    results.push({
      target: `Release ${need.tag}`,
      tag: need.tag,
      item: need.item,
      eligible: stewardMayRerunRelease(need, personTags),
      checkRuns: await releaseChecks(need.tag, observation, room),
    });
  }
  return results;
}
