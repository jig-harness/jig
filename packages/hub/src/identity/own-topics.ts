// Scope: `topic.own`, the topics that a signed-in person can name for an agent's
// token. It is a read of the caller's own topics and has no field to ask for
// anybody else's.
import { MAX_OWN_TOPICS, type OwnTopicsRequest } from "@jig/protocol/topic-own";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler } from "../server/types.ts";
import { checkAuthority } from "../viewer/recovery-authority.ts";
import type { IdentityContext } from "./context.ts";
import { reply } from "./joins.ts";
import { viewerValue } from "./refusals.ts";
import { sessionOf } from "./viewer-handlers.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

export function ownTopicsHandler(
  context: IdentityContext,
  viewers: Pick<ViewerSessions, "verifyAccess">,
): Readonly<Record<"topic.own", HubHandler>> {
  const { hub } = context;
  return {
    async "topic.own"(request) {
      const { access } = sessionOf(request);
      // The route takes a browser only. This holds if that ever changes.
      if (access.audience !== "browser" || access.principalKind !== "human")
        throw new RequestRefusal("outside-scope");
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const person = await hub.findTopicPerson(access.principalId);
      if (!person.ok) throw new RequestRefusal("recovery-paused", 2_000);
      const own =
        person.value === undefined
          ? undefined
          : await hub.findTopics(
              { person: person.value, reaches: () => () => true },
              { most: MAX_OWN_TOPICS },
            );
      if (own && !own.ok) throw new RequestRefusal("recovery-paused", 2_000);
      // The titles came from the log, and the session may have ended meanwhile.
      // The list itself has asked again whose each topic is.
      viewerValue(viewers.verifyAccess(access));
      const { topics = [], more = false } = own?.value ?? {};
      return reply(context, request.message as OwnTopicsRequest, "topic.own", {
        topics: topics.map(({ topicId, title, changedAtMs }) => ({
          topicId,
          title,
          changedAtMs,
        })),
        more,
      });
    },
  };
}
