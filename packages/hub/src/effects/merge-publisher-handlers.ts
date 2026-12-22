import {
  isPublisherMergeRequest,
  type PublisherMergeRequest,
} from "@jig/protocol/contract";
import { type IdentityContext, secretHash } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import {
  isRefusalCode,
  type RefusalCode,
  RequestRefusal,
} from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import type { MergeOptions } from "../work/merge-handlers.ts";

/** A storage refusal by its name on the wire. */
function wireCode(code: string): RefusalCode {
  if (code === "busy") return "hub-busy";
  if (code === "combination-refused") return "version-incompatible";
  return isRefusalCode(code) ? code : "internal-defect";
}

type Payload = PublisherMergeRequest["payload"];

/** What the Hub believes of a report. A host that sends must show that it
 * checked the front's current secret. A host that sends no merges holds no
 * secret, so it is trusted for that statement as for `isolated` itself. */
function checkedReport(context: IdentityContext, requested: Payload): Payload {
  if (requested.step !== "poll" && requested.step !== "report")
    return requested;
  const sameOrigin = requested.dashboardOrigin === context.dashboardOrigin;
  if (requested.step === "report")
    return { ...requested, isolated: requested.isolated && sameOrigin };
  return {
    ...requested,
    isolated:
      requested.isolated &&
      sameOrigin &&
      !!context.frontSecret &&
      requested.frontSecretDigest ===
        `sha256:${secretHash(context.frontSecret)}`,
  };
}

export function mergePublisherHandler(
  context: IdentityContext,
  options: MergeOptions,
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
    const payload = checkedReport(context, message.payload);
    const result = await hub.publisherMerge(payload, {
      caller: {
        hostId: enrollment.hostId,
        generation: enrollment.generation,
        boot: principal.incarnation,
        grantRevision: enrollment.grantRevision,
        authorityGeneration: principal.authorityGeneration,
        nowMs: now(),
        repositories: enrollment.scope.repositories,
      },
      ...options,
      random: () => random(16).toString("hex"),
    });
    if (!result.ok) throw new RequestRefusal(wireCode(result.code));
    if (!result.payload) throw new RequestRefusal("internal-defect");
    return reply(context, message, "merge.send.reply", result.payload);
  };
}
