// Scope: a person on their own signed-in page, for every call about topics and
// their questions: who it is, how a write of theirs is marked, and what of other
// people the page may show.
import { createHmac } from "node:crypto";
import { TOPIC_NOT_HERE } from "@jig/protocol/topic-calls";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { type RefusalCode, RequestRefusal } from "../server/refusal.ts";
import type { HubRequest } from "../server/types.ts";
import { canonicalJson } from "../storage/records.ts";
import type { TopicSender } from "../storage/topic-writes.ts";
import { checkAuthority } from "../viewer/recovery-authority.ts";
import { derivedKey, type IdentityContext } from "./context.ts";
import { viewerValue } from "./refusals.ts";
import { readValue } from "./topic-handlers.ts";
import { sessionOf } from "./viewer-handlers.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

const DAY_MS = 24 * 3_600_000;

export const told = (code: RefusalCode, reason: string, retryMs?: number) =>
  new RequestRefusal(code, retryMs, undefined, reason);
export const notHere = () => told("not-found", TOPIC_NOT_HERE);

/** When somebody works is theirs. The day is enough for another reader. */
export const shownTime = (atMs: number, own: boolean): number =>
  own ? atMs : atMs - (atMs % DAY_MS);

/** A person in a browser, by the proof that belongs to the listener. */
function personOf(request: HubRequest): ViewerAccess {
  const { access } = sessionOf(request);
  const proof = request.listener === "feed" ? "front" : "session";
  if (
    request.principal.kind !== proof ||
    access.audience !== "browser" ||
    access.principalKind !== "human" ||
    (proof === "session" && !access.sessionHash)
  )
    throw new RequestRefusal("outside-scope");
  return access;
}

export function pagePeople(
  context: IdentityContext,
  viewers: Pick<ViewerSessions, "verifyAccess">,
) {
  const { hub } = context;
  const secret = derivedKey(context, "topics");
  const mark = (...parts: readonly unknown[]) =>
    createHmac("sha256", secret).update(canonicalJson(parts)).digest("hex");
  return {
    async admitted(request: HubRequest) {
      const access = personOf(request);
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const person = readValue(await hub.findTopicPerson(access.principalId));
      return { access, person };
    },

    /** Who sends a write, with the marks of its key and of what it asks. */
    senderOf<Operation extends TopicSender["operation"]>(
      request: HubRequest,
      access: ViewerAccess,
      person: string,
      operation: Operation,
      { idempotencyKey, ...asked }: { readonly idempotencyKey: string },
    ) {
      return {
        person,
        operation,
        keyMark: mark("key", access.principalId, operation, idempotencyKey),
        requestMark: `sha256:${mark("request", asked)}`,
        stands: () =>
          !request.signal.aborted && viewers.verifyAccess(access).ok,
      };
    },

    /** The name that a person's number leads to now. An erased one leads to
     * nobody. */
    async nameOf(actor: string): Promise<string | null> {
      const principal = readValue(await hub.findTopicPrincipal(actor));
      return (principal && hub.viewerProfile(principal)?.displayName) || null;
    },
  };
}
