// Scope: what a host may read of the repair round it carries out (OP-HOST-08):
// the pull request, and exactly the threads and failed checks the round
// answers. Their texts are not here. The host reads those at the forge by these
// names, and gives them to its worker as data.
import {
  isWorldReadRequest,
  type WorldReadReply,
} from "@jig/protocol/contract";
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
  const { hub, now } = context;
  return {
    "world.read"({ message, principal }) {
      if (!isWorldReadRequest(message))
        throw new RequestRefusal("invalid-request");
      if (principal.kind !== "host") throw new RequestRefusal("unauthorized");
      const found = hub.findCredential(principal.credentialId);
      if (!found?.live) throw new RequestRefusal("credential-revoked");
      const { hostId, scope } = found.enrollment;
      const { workId, include, reviewContinuation } = message.payload;
      // Nothing else is served yet, and leaving it out would state its absence.
      if (
        reviewContinuation ||
        include.some((part) => !["pr", "threads", "ci"].includes(part))
      )
        throw new RequestRefusal("not-found");
      const running = hub.runningRound(workId, hostId);
      if (!running) throw new RequestRefusal("not-found");
      if (!scope.repositories.includes(running.round.repo))
        throw new RequestRefusal("outside-scope");
      const world = worldOf(workId, running);
      const snapshotDigest = digestBytes(
        new TextEncoder().encode(canonicalJson(world)),
      );
      return reply(context, message, "world.snapshot", {
        ...world,
        snapshotDigest,
        serverTimeMs: now(),
      });
    },
  };
}
