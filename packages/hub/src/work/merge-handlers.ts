import type { MergeShowRequest } from "@jig/protocol/contract";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { MergeDecisionScope } from "../storage/merge-pulls.ts";
import type { MergeCommand } from "../storage/merge-wishes.ts";
import { checkAuthority } from "../viewer/recovery-authority.ts";
import { isMergeComputer } from "./merge-controls.ts";

export type MergeOptions = Pick<
  MergeDecisionScope,
  "repositories" | "readiness" | "isolatedHost"
>;

function scopeFor(request: HubRequest, options: MergeOptions) {
  const { access } = sessionOf(request);
  const proof = request.listener === "feed" ? "front" : "session";
  if (
    request.principal.kind !== proof ||
    access.audience !== "browser" ||
    access.principalKind !== "human" ||
    (proof === "session" && !access.sessionHash)
  )
    throw new RequestRefusal("outside-scope");
  const { userAgent, mobile } = request.browserDevice ?? {};
  return {
    ...options,
    access,
    computer: isMergeComputer(userAgent ?? undefined, mobile ?? undefined),
  };
}

function refusal(code: string): RequestRefusal {
  switch (code) {
    case "busy":
      return new RequestRefusal("hub-busy", 1_000);
    case "work-held":
      return new RequestRefusal("work-stopped");
    case "exclusive-target-conflict":
      return new RequestRefusal("exclusivity-held");
    case "grant-stale":
    case "outside-scope":
    case "deadline-passed":
    case "recovery-paused":
    case "not-found":
    case "key-reused":
    case "already-consumed":
    case "stale-revision":
    case "effect-forbidden":
      return new RequestRefusal(code);
    default:
      return new RequestRefusal("internal-defect");
  }
}

export function mergeHandlers(
  context: IdentityContext,
  { verifyAccess }: Pick<ViewerSessions, "verifyAccess">,
  options: MergeOptions = { repositories: [] },
): Record<MergeCommand["kind"] | "merge.show", HubHandler> {
  const { hub, now, random } = context;
  const grant = (access: MergeDecisionScope["access"]) => ({
    grantRevision: access.grantRevision,
    grantExpiresAtMs: access.grantExpiresAtMs,
    serverTimeMs: now(),
  });
  const command: HubHandler = async (request) => {
    const scope = scopeFor(request, options);
    const message = request.message as MergeCommand;
    const { forgeLogin } = scope.access;
    const result = await hub.decideMergeWish(message, {
      ...scope,
      ...(forgeLogin ? { forgeLogin } : {}),
      signal: request.signal,
      verify: () => verifyAccess(scope.access),
      newId: () => random(16).toString("hex"),
    });
    if (!result.ok) throw refusal(result.code);
    return reply(context, message, "request.recorded", {
      ...result.receipt,
      ...grant(scope.access),
    });
  };
  return {
    "merge.wish": command,
    "merge.withdraw": command,
    async "merge.show"(request) {
      const scope = scopeFor(request, options);
      const message = request.message as MergeShowRequest;
      await checkAuthority(hub, request.signal);
      viewerValue(verifyAccess(scope.access));
      const shown = hub.showMergeWishes(message.payload.workIds, scope);
      await checkAuthority(hub, request.signal);
      viewerValue(verifyAccess(scope.access));
      return reply(context, message, "merge.status", {
        ...shown,
        ...grant(scope.access),
      });
    },
  };
}
