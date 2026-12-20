import type {
  PublicationDecideRequest,
  PublicationShowRequest,
} from "@jig/protocol/contract";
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

export function publicationActions({
  hub,
  viewers,
  repositoryOf,
  verifiedHosts,
  now,
  generation,
}: Options): Readonly<Record<string, HubHandler>> {
  function accessFor(request: HubRequest) {
    if (
      request.principal.kind !== "session" &&
      request.principal.kind !== "front"
    )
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

  return {
    async "work.publication.show"(request) {
      const access = accessFor(request);
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const {
        id,
        payload: { workId },
      } = request.message as PublicationShowRequest;
      const repo = repositoryOf(workId);
      if (!repo || !access.repositories.includes(repo))
        throw new RequestRefusal("not-found");
      const status = hub.publicationStatus(workId, generation, verifiedHosts);
      const computer = request.computerBrowser === true;
      return {
        status: 200,
        message: {
          kind: "work.publication.status",
          v: 1,
          id: crypto.randomUUID(),
          replyTo: id,
          payload: {
            ...status,
            canApprove:
              status.canApprove &&
              (computer ||
                !(
                  "preview" in status && status.preview?.protectedFiles.length
                )),
            grantRevision: access.grantRevision,
            grantExpiresAtMs: access.grantExpiresAtMs,
            serverTimeMs: now(),
          },
        },
      };
    },
    async "work.publication.decide"(request) {
      const access = accessFor(request);
      await checkAuthority(hub, request.signal);
      const { id, payload } = request.message as PublicationDecideRequest;
      const repo = repositoryOf(payload.workId);
      if (!repo || !access.repositories.includes(repo))
        throw new RequestRefusal("not-found");
      const result = await hub.decidePublication({
        id,
        intent: payload,
        access,
        nowMs: now(),
        generation,
        computer: request.computerBrowser === true,
        verifiedHosts,
        verify() {
          return (
            !request.signal.aborted &&
            viewers.verifyAccess(access).ok &&
            repositoryOf(payload.workId) === repo
          );
        },
      });
      if (!result.ok) {
        const { code } = result;
        if (code === "busy") throw new RequestRefusal("hub-busy");
        if (code === "work-held") throw new RequestRefusal("work-stopped");
        throw new RequestRefusal(
          isRefusalCode(code) ? code : "recovery-paused",
        );
      }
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
