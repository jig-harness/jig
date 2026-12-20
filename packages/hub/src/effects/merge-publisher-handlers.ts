import { isPublisherMergeRequest } from "@jig/protocol/contract";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { isRefusalCode, RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { MergeRepository } from "../storage/merge-pulls.ts";

export function mergePublisherHandler(
  context: IdentityContext,
  repositories: readonly MergeRepository[],
): HubHandler {
  return async ({ principal, message }) => {
    if (principal.kind !== "host" || principal.audience !== "host")
      throw new RequestRefusal("outside-scope");
    if (!isPublisherMergeRequest(message))
      throw new RequestRefusal("invalid-request");
    const { hub, now, random } = context;
    const owner = hub.findCredential(principal.credentialId);
    if (!owner?.live || owner.enrollment.role !== "dispatcher")
      throw new RequestRefusal("outside-scope");
    const { enrollment } = owner;
    const result = await hub.publisherMerge(message.payload, {
      caller: {
        hostId: enrollment.hostId,
        generation: enrollment.generation,
        boot: principal.incarnation,
        grantRevision: enrollment.grantRevision,
        authorityGeneration: principal.authorityGeneration,
        nowMs: now(),
        repositories: enrollment.scope.repositories,
      },
      repositories,
      random: () => random(16).toString("hex"),
    });
    if (!result.ok)
      throw new RequestRefusal(
        result.code === "busy"
          ? "hub-busy"
          : isRefusalCode(result.code)
            ? result.code
            : "internal-defect",
      );
    if (!result.payload) throw new RequestRefusal("internal-defect");
    return reply(context, message, "merge.send.reply", result.payload);
  };
}
