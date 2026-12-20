// Scope: who may talk to one recovered Hub instance: the proofs its listeners
// ask of hosts and viewers, the handlers of the identity and effect requests,
// and the administration that only the server's own account reaches.
import { effectAdministration } from "../effects/administration.ts";
import { effectHandlers } from "../effects/handlers.ts";
import { administration } from "./administration.ts";
import { hostAuth } from "./authentication.ts";
import { type HubIdentityOptions, identityContext } from "./context.ts";
import { hostHandlers } from "./hosts.ts";
import { joinHandlers } from "./joins.ts";
import { viewerAdministration } from "./viewer-administration.ts";
import { viewerHandlers } from "./viewer-handlers.ts";
import { viewerSessions } from "./viewer-sessions.ts";

export async function createHubIdentity(options: HubIdentityOptions) {
  const context = identityContext(options);
  const viewers = await viewerSessions(context);
  return {
    auth: { ...hostAuth(context), ...viewers.auth },
    handlers: {
      host: {
        ...joinHandlers(context),
        ...hostHandlers(context),
        ...effectHandlers(context),
      },
      ...viewerHandlers(context, viewers),
    },
    administration: {
      ...administration(context),
      ...viewerAdministration(context, viewers),
      ...effectAdministration(context),
    },
    viewers,
    /** What a joining host pins before its first request. */
    keyFingerprint: context.hubKeyFingerprint,
  };
}

export type Administration = Awaited<
  ReturnType<typeof createHubIdentity>
>["administration"];
