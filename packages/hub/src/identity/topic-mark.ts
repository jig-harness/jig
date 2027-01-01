// Scope: how the permanent log names a topic beside a token. The plain names
// would lead from the topic through the token's row to its person for ever.
import { createHmac } from "node:crypto";
import { canonicalJson } from "../storage/records.ts";
import { derivedKey } from "./context.ts";

/** The mark of a topic for a token, another one for each pair. The topic's
 * first event holds that of the token that created it, and a token's own terms
 * hold those of the topics that its person named for it. Only this Hub's key
 * makes it, so with another signing key no earlier mark is found again. */
export type TopicMark = (topicId: string, tokenId: string) => string;

export function topicMark(
  context: Parameters<typeof derivedKey>[0],
): TopicMark {
  const key = derivedKey(context, "topic-token");
  return (topicId, tokenId) =>
    createHmac("sha256", key)
      .update(canonicalJson([topicId, tokenId]))
      .digest("hex");
}
