// Scope: a person's answer to a question that an agent asked through the Hub
// (OP-VIEW-22, POST /feed/work/answer). Whoever may operate the repository's
// work in a signed-in browser may answer, and nobody else.
import { operatesOn } from "../core/viewer/access.ts";
import type { WorkAnswerRequest } from "@jig/protocol/contract";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { isRefusalCode, RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/recovered.ts";
import { checkAuthority } from "./recovery-authority.ts";

interface Options {
  readonly hub: RecoveredHubStorage;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositoryOf: (workId: string) => string | undefined;
  readonly verifiedHosts: readonly string[];
  readonly now: () => number;
  readonly generation: number;
}

const RETRY_MS = 2_000;

function refusal(code: string): RequestRefusal {
  if (code === "busy") return new RequestRefusal("hub-busy");
  if (code === "evidence-unread")
    return new RequestRefusal(
      "hub-busy",
      RETRY_MS,
      undefined,
      "The Hub is still reading a change of the issue",
    );
  // The question has no such option.
  if (code === "proposal-mismatch")
    return new RequestRefusal("invalid-request");
  return new RequestRefusal(isRefusalCode(code) ? code : "recovery-paused");
}

function accessFor(request: HubRequest) {
  const { principal } = request;
  if (principal.kind !== "session" && principal.kind !== "front")
    throw new RequestRefusal("outside-scope");
  const { access } = sessionOf(request);
  if (
    access.audience !== "browser" ||
    access.principalKind !== "human" ||
    !access.capabilities.includes("work.operate") ||
    !access.capabilities.includes("work.read")
  )
    throw new RequestRefusal("outside-scope");
  return access;
}

export function answerActions({
  hub,
  viewers,
  repositoryOf,
  verifiedHosts,
  now,
  generation,
}: Options): Readonly<Record<"work.answer", HubHandler>> {
  return {
    async "work.answer"(request) {
      const access = accessFor(request);
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const { id, payload } = request.message as WorkAnswerRequest;
      const repo = repositoryOf(payload.workId);
      if (!repo || !operatesOn(access, repo))
        throw new RequestRefusal("not-found");
      const result = await hub.answerQuestion({
        id,
        intent: payload,
        access,
        repoId: repo,
        nowMs: now(),
        generation,
        verifiedHosts,
        verify: () =>
          !request.signal.aborted &&
          viewers.verifyAccess(access).ok &&
          repositoryOf(payload.workId) === repo,
      });
      if (!result.ok) throw refusal(result.code);
      return {
        status: 200,
        message: {
          kind: "request.recorded",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: id,
          payload: {
            ...result.value,
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            serverTimeMs: now(),
          },
        },
      };
    },
  };
}
