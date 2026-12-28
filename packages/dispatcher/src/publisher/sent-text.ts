// Scope: the text that a write to the forge sent, from the host's own record of
// the attempt, for a person who has to compare it with what the forge shows.
import { excerptOf, type SentText } from "@jig/protocol/sent-text";
import type { PublishEffect } from "./effects.ts";
import { digestOf, type PublicationClaim } from "./proposal.ts";
import type { openPublications, Prepared } from "./publications.ts";

interface Sent {
  readonly request: Pick<PublicationClaim, "workId" | "attempt"> &
    PublishEffect;
}

/** The text of this very write, or undefined when the record has another. */
function textIn(
  { title, body, round }: Prepared,
  target: Extract<PublishEffect, { effectKind: "forge.write" }>["target"],
): SentText | undefined {
  if (target.action === "pr-open")
    return target.titleDigest === digestOf(title) &&
      target.bodyDigest === digestOf(body)
      ? excerptOf(title, body)
      : undefined;
  if (target.action !== "reply-thread") return undefined;
  const { threadId, bodyDigest } = target;
  const reply = round?.replies.find((one) => one.threadId === threadId);
  return reply && digestOf(reply.body) === bodyDigest
    ? excerptOf(null, reply.body)
    : undefined;
}

/** An excerpt of the reply or the pull request that an effect sent. */
export const sentTextIn =
  (
    publications: ReturnType<typeof openPublications>,
    instanceId: string,
    allowed: (prepared: Prepared) => boolean,
  ) =>
  ({ request }: Sent): SentText | undefined => {
    if (request.effectKind !== "forge.write") return undefined;
    const prepared = publications.of(instanceId, request).prepared();
    return prepared &&
      allowed(prepared) &&
      request.target.repo === prepared.repo
      ? textIn(prepared, request.target)
      : undefined;
  };
