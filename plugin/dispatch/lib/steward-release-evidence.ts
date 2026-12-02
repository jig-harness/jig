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
import type { ReleasePolicy } from "./release-groups.ts";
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
  policy: ReleasePolicy,
): boolean {
  return (
    !policy.personTags &&
    !policy.noReruns &&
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
  const policy = releasePolicyOf(values);
  const results: StewardReleaseEvidence[] = [];
  for (const need of releaseNeeds(repo.slug, root)) {
    if (need.item === null) continue;
    results.push({
      target: `Release ${need.tag}`,
      tag: need.tag,
      item: need.item,
      eligible: stewardMayRerunRelease(need, policy),
      // Do not spend the shared forge allowance on a release the policy has
      // already made ineligible; eligible releases must get a fair chance.
      checkRuns: stewardMayRerunRelease(need, policy)
        ? await releaseChecks(need.tag, observation, room)
        : failed(
            "unreadable",
            "the release is not eligible for an unattended rerun",
          ),
    });
  }
  return results;
}
