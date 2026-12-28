// Scope: ending a viewer's browser sessions: the record, and what else hangs on
// a session in this process.
import { viewerDecisionFailure } from "../adapters/viewer/recovered-directory.ts";
import type { StoredSession } from "../storage/index.ts";
import type { IdentityContext } from "./context.ts";
import { viewerRefusal } from "./refusals.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

/** End this session, or all of the person's with the tokens made from them. */
export async function endViewerSessions(
  { hub, onSessionsEnded }: IdentityContext,
  { directory }: Pick<ViewerSessions, "directory">,
  {
    principalId,
    sessionHash,
  }: Pick<StoredSession, "principalId" | "sessionHash">,
  all: boolean,
): Promise<void> {
  const ended = await hub.endSessions(principalId, sessionHash, all);
  if (!ended.ok) throw viewerRefusal(viewerDecisionFailure(ended));
  onSessionsEnded?.(principalId, sessionHash, all);
  directory.announce(principalId);
}
