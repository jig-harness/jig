// Scope: context messages in the Inbox: `inbox.post` (OP-EXT-12, POST
// /feed/inbox) and `inbox.list` (OP-EXT-13, POST /feed/inbox/list). A person in
// a signed-in browser, behind the trusted front, or a CLI token posts to a
// repository its grant covers with `work.operate`; whoever reads that
// repository's work reads its messages. A message stores context only: it
// never answers a parked decision, retries work, authorizes a write or changes
// what is eligible.
import { repositoriesWith } from "../core/viewer/access.ts";
import {
  INBOX_MESSAGE_LIFETIME_MS,
  type InboxListRequest,
  type InboxMessage,
  type InboxPostRequest,
  inboxOrder,
  MAX_INBOX_LIST,
  MAX_INBOX_LIST_BYTES,
  MAX_INBOX_POSTS_PER_HOUR,
  QUESTION_BELONGS_TO_A_TOPIC,
} from "@jig/protocol/inbox-post";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { isRefusalCode, RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { checkAuthority } from "./recovery-authority.ts";

export interface InboxPostOptions {
  readonly hub: Pick<
    RecoveredHubStorage,
    "ready" | "postInboxMessage" | "inboxMessages"
  >;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly now: () => number;
}

function refusal(code: string): RequestRefusal {
  if (code === "busy") return new RequestRefusal("hub-busy");
  if (code === "question-refused")
    return new RequestRefusal(
      "invalid-request",
      undefined,
      undefined,
      QUESTION_BELONGS_TO_A_TOPIC,
    );
  return new RequestRefusal(isRefusalCode(code) ? code : "recovery-paused");
}

/** A person's browser or a CLI token holding `capability`. */
function accessFor(request: HubRequest, capability: string) {
  const { access } = sessionOf(request);
  const person =
    access.audience === "browser" && access.principalKind === "human";
  if (
    (!person && access.audience !== "cli") ||
    !access.capabilities.some((held) => held === capability)
  )
    throw new RequestRefusal("outside-scope");
  return access;
}

export function inboxPostHandlers({
  hub,
  viewers,
  now,
}: InboxPostOptions): Readonly<
  Record<"inbox.post" | "inbox.list", HubHandler>
> {
  return {
    async "inbox.post"(request) {
      const access = accessFor(request, "work.operate");
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const { id, payload } = request.message as InboxPostRequest;
      const { idempotencyKey, kind, text } = payload;
      const repoId = repositoriesWith(access, "work.operate").find(
        (repo) => repo.toLowerCase() === payload.repoId.toLowerCase(),
      );
      if (!repoId) throw new RequestRefusal("outside-scope");
      const posted = await hub.postInboxMessage({
        sender: access.principalId,
        idempotencyKey,
        terms: {
          repoId,
          kind,
          text,
          workId: payload.workId ?? null,
          dueAtMs: payload.dueAtMs ?? null,
          frees: payload.frees ?? null,
          device: payload.device ?? null,
          answerWhere: payload.answerWhere ?? null,
        },
        maxPerHour: MAX_INBOX_POSTS_PER_HOUR,
        // Inside the serialized decision: a grant revoked or a request
        // abandoned while it waited writes nothing.
        verify: () =>
          !request.signal.aborted &&
          viewers.verifyAccess(access).ok &&
          access.grantExpiresAtMs > now(),
      });
      if (!posted.ok) throw refusal(posted.code);
      return {
        status: 200,
        message: {
          kind: "inbox.post",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: id,
          payload: {
            messageId: posted.message.messageId,
            postedAtMs: posted.message.postedAtMs,
            created: posted.changed,
          },
        },
      };
    },

    async "inbox.list"(request) {
      const access = accessFor(request, "work.read");
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const { id, payload } = request.message as InboxListRequest;
      const serverTimeMs = now();
      // Room for the envelope and the counts.
      let room = MAX_INBOX_LIST_BYTES - 1_024;
      const read = await hub.inboxMessages(
        repositoriesWith(access, "work.read"),
        serverTimeMs - INBOX_MESSAGE_LIFETIME_MS,
        payload.limit ?? MAX_INBOX_LIST,
      );
      if (!read.ok) throw refusal(read.code);
      // The grant may have changed while the text was read.
      request.signal.throwIfAborted();
      viewerValue(viewers.verifyAccess(access));
      const { messages, total } = read.value;
      const shown: InboxMessage[] = [];
      const listed = messages.map(
        (stored): InboxMessage => ({ ...stored, untrusted: true }),
      );
      for (const message of listed.sort(inboxOrder)) {
        room -= Buffer.byteLength(JSON.stringify(message)) + 1;
        if (room < 0) break;
        shown.push(message);
      }
      return {
        status: 200,
        message: {
          kind: "inbox.list",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: id,
          payload: {
            serverTimeMs,
            messages: shown,
            more: total - shown.length,
          },
        },
      };
    },
  };
}
