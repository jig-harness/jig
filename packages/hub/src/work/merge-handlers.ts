import { holdsOn } from "../core/viewer/access.ts";
import type { MergeControl, MergeShowRequest } from "@jig/protocol/contract";
import type { IdentityContext } from "../identity/context.ts";
import { reply } from "../identity/joins.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { MergeDecisionScope } from "../storage/merge-pulls.ts";
import { withoutWait } from "../storage/merge-wish-rows.ts";
import type { MergeCommand } from "../storage/merge-wishes.ts";
import { checkAuthority } from "../viewer/recovery-authority.ts";

export type MergeOptions = Pick<
  MergeDecisionScope,
  "repositories" | "readiness" | "isolatedHost"
> & {
  readonly looked?: (repo: string, pull: number, again: boolean) => void;
};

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
  return {
    ...options,
    access,
    computer: request.computerBrowser === true,
  };
}

/** A page from before the reason existed refuses a reply that has it. */
const withoutReason = (item: MergeControl): MergeControl =>
  item.wish ? { ...item, wish: withoutWait(item.wish) } : item;

/** A page from before the names existed refuses a reply that has them. */
const withoutBlockers = ({
  failedChecks: _checks,
  unread: _unread,
  ...item
}: MergeControl): MergeControl => item;

/** A page from before findings had a word of their own refuses that word. It
 * says that the review threads are open, which asks for the same thing. */
function withoutFindings({
  openFindings: _findings,
  unread,
  ...item
}: MergeControl): MergeControl {
  const known = unread?.filter((fact) => fact !== "findings");
  return {
    ...item,
    waitsFor: [
      ...new Set(
        item.waitsFor.map((wait) => (wait === "findings" ? "threads" : wait)),
      ),
    ],
    ...(known?.length ? { unread: known } : {}),
  };
}

function forPage(request: HubRequest, items: readonly MergeControl[]) {
  return items.map((item) => {
    const reasoned = request.mergeWaitReason ? item : withoutReason(item);
    const named = request.mergeFindings ? reasoned : withoutFindings(reasoned);
    return request.mergeBlockers ? named : withoutBlockers(named);
  });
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
    const result = await hub.decideMergeWish(message, {
      ...scope,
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
      for (const { repoId, prNumber } of shown.items)
        options.looked?.(
          repoId,
          prNumber,
          request.askMergeAgain === true &&
            holdsOn(scope.access, "work.merge", repoId),
        );
      return reply(context, message, "merge.status", {
        ...shown,
        items: forPage(request, shown.items),
        ...grant(scope.access),
      });
    },
  };
}
