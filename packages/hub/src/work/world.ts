// Scope: what a host may read for its active round or follow-up (OP-HOST-08).
// For a follow-up, the Hub reads bounded review evidence of the recorded merge.
import {
  isWorldReadRequest,
  type WorldReadReply,
} from "@jig/protocol/contract";
import { withPlainComments } from "@jig/protocol/author-trust";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { RunningRound } from "../storage/drive-rounds.ts";
import { canonicalJson } from "../storage/records.ts";

type World = WorldReadReply["payload"];
type Check = NonNullable<World["failedChecks"]>[number];

/** The apps whose checks have a provider of their own name. */
const PROVIDERS: Readonly<Record<string, Check["provider"]>> = {
  "github-actions": "github-actions",
  buildkite: "buildkite",
  "circleci-checks": "circleci",
};
const MAX_NAME = 128;

function worldOf(
  workId: string,
  { round, evidenceRevision }: RunningRound,
): Omit<World, "snapshotDigest" | "serverTimeMs"> {
  const { repo, prNumber, branch, headSha, baseSha, points, checks } = round;
  const mergeableState =
    round.task === "conflict.resolve" ? "dirty" : "unknown";
  return {
    workId,
    repo,
    evidenceRevision,
    headSha,
    baseSha,
    pr: { prNumber, branch, headSha, baseSha, mergeableState },
    threads: points.map(({ id, revision }) => ({
      threadId: id,
      threadRevision: revision,
      resolved: false,
    })),
    failedChecks: checks.map(({ id, name, app }) => ({
      provider: PROVIDERS[app ?? ""] ?? "custom",
      runId: id,
      // A rerun has another run ID.
      runAttempt: 1,
      checkName: name.slice(0, MAX_NAME),
    })),
  };
}

export function worldHandlers(
  context: IdentityContext,
): Record<"world.read", HubHandler> {
  const { hub, now, followupThreads } = context;
  const snapshot = (
    message: Parameters<typeof reply>[1],
    world: Omit<World, "snapshotDigest" | "serverTimeMs">,
  ) =>
    reply(context, message, "world.snapshot", {
      ...world,
      snapshotDigest: digestBytes(
        new TextEncoder().encode(canonicalJson(world)),
      ),
      serverTimeMs: now(),
    });

  async function mergedThreads(
    workId: string,
    hostId: string,
    repositories: readonly string[],
    signal: AbortSignal,
    takesTrust = false,
  ) {
    const running = hub.runningFollowup(workId, hostId);
    if (!running) return undefined;
    const { repo, prNumber, mergeSha, evidenceRevision } = running;
    if (!repositories.includes(repo)) throw new RequestRefusal("outside-scope");
    const repositoryId = workId.split(":")[2] ?? "";
    const read = await followupThreads?.(
      repositoryId,
      prNumber,
      mergeSha,
      signal,
    );
    const still = hub.runningFollowup(workId, hostId);
    if (still?.evidenceRevision !== evidenceRevision)
      throw new RequestRefusal("stale-revision");
    // A host of an older release refuses a reply with the new fields.
    const threads = takesTrust ? read : read?.map(withPlainComments);
    return { workId, repo, evidenceRevision, ...(threads ? { threads } : {}) };
  }
  return {
    async "world.read"({ message, principal, signal }) {
      if (!isWorldReadRequest(message))
        throw new RequestRefusal("invalid-request");
      if (principal.kind !== "host") throw new RequestRefusal("unauthorized");
      const found = hub.findCredential(principal.credentialId);
      if (!found?.live) throw new RequestRefusal("credential-revoked");
      const { hostId, scope } = found.enrollment;
      const { workId, include, reviewContinuation, authorTrust } =
        message.payload;
      // Nothing else is served yet, and leaving it out would state its absence.
      if (
        reviewContinuation ||
        include.some((part) => !["pr", "threads", "ci"].includes(part))
      )
        throw new RequestRefusal("not-found");
      if (include.length === 1 && include[0] === "threads") {
        const followup = await mergedThreads(
          workId,
          hostId,
          scope.repositories,
          signal,
          authorTrust,
        );
        if (followup) return snapshot(message, followup);
      }
      const running = hub.runningRound(workId, hostId);
      if (!running) throw new RequestRefusal("not-found");
      if (!scope.repositories.includes(running.round.repo))
        throw new RequestRefusal("outside-scope");
      return snapshot(message, worldOf(workId, running));
    },
  };
}
