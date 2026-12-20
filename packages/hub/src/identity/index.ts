// Scope: host identity for one recovered Hub instance: the proofs its listener
// asks for, the handlers of the identity requests, and the administration that
// only the server's own account reaches.
import { administration } from "./administration.ts";
import { hostAuth } from "./authentication.ts";
import { type HostIdentityOptions, identityContext } from "./context.ts";
import { hostHandlers } from "./hosts.ts";
import { joinHandlers } from "./joins.ts";

export function createHostIdentity(options: HostIdentityOptions) {
  const context = identityContext(options);
  return {
    auth: hostAuth(context),
    handlers: { ...joinHandlers(context), ...hostHandlers(context) },
    administration: administration(context),
    /** What a joining host pins before its first request. */
    keyFingerprint: context.hubKeyFingerprint,
  };
}

export type HostIdentity = ReturnType<typeof createHostIdentity>;
