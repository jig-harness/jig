// Scope: the company's identity provider in the running Hub: one connection for
// the whole process, and what the operator reads of the sign-ins it failed.
import type { HubClock } from "../core/clock.ts";
import type { BoundedLogger } from "../core/logger.ts";
import type { OidcAccess } from "../identity/context.ts";
import type { SignInFailure } from "../identity/sign-in.ts";
import { createOidcProvider } from "../oidc/provider.ts";
import type { Config } from "./config.ts";

/** One line a minute for each reason, however often people try. */
const SAME_FAILURE_MS = 60_000;

const REASONS = {
  "address-refused": true,
  "algorithm-refused": true,
  "answer-invalid": true,
  "audience-mismatch": true,
  "client-refused": true,
  "code-refused": true,
  "discovery-endpoint-refused": true,
  "discovery-issuer-mismatch": true,
  "hub-paused": true,
  "hub-quarantined": true,
  "issuer-mismatch": true,
  "key-unknown": true,
  "nonce-mismatch": true,
  "pkce-unsupported": true,
  "provider-said-access-denied": true,
  "provider-said-consent-required": true,
  "provider-said-interaction-required": true,
  "provider-said-invalid-request": true,
  "provider-said-invalid-scope": true,
  "provider-said-login-required": true,
  "provider-said-server-error": true,
  "provider-said-something-else": true,
  "provider-said-temporarily-unavailable": true,
  "provider-said-unauthorized-client": true,
  "provider-said-unsupported-response-type": true,
  "provider-unavailable": true,
  "redirect-refused": true,
  "request-refused": true,
  "response-issuer-mismatch": true,
  "signature-invalid": true,
  "subject-invalid": true,
  "token-expired": true,
  "token-malformed": true,
  "token-not-yet-valid": true,
  "too-many-sign-ins": true,
} satisfies Record<SignInFailure, true>;

export const SIGN_IN_LOG_EVENTS = {
  "hub.sign-in-failed": { code: { codes: Object.keys(REASONS) } },
};

/** Tell the operator why sign-ins fail: the reason alone, never an answer. */
function signInFailures(
  clock: Pick<HubClock, "monotonicMs">,
  logger: Pick<BoundedLogger, "log">,
) {
  const toldAtMs = new Map<SignInFailure, number>();
  return (reason: SignInFailure): void => {
    const nowMs = clock.monotonicMs();
    const last = toldAtMs.get(reason);
    if (last !== undefined && nowMs - last < SAME_FAILURE_MS) return;
    toldAtMs.set(reason, nowMs);
    logger.log({
      level: "warn",
      event: "hub.sign-in-failed",
      fields: { code: reason },
    });
  };
}

/** The provider of this process. Disposing it ends the requests it still has. */
export function connectProvider(
  { oidc, oidcClientSecret, storage }: Config,
  options: {
    readonly clock: HubClock;
    readonly logger: Pick<BoundedLogger, "log">;
    readonly recoveryEpoch: number;
    readonly served: OidcAccess["served"];
  },
): (Disposable & { readonly access: OidcAccess }) | undefined {
  if (!oidc || oidcClientSecret === undefined) return undefined;
  const { issuer, clientId, endpointHosts, scopes } = oidc;
  const { clock, logger, recoveryEpoch, served } = options;
  const stopping = new AbortController();
  const provider = createOidcProvider({
    issuer,
    clientId,
    clientSecret: oidcClientSecret,
    endpointHosts,
    clock,
    recoveryEpoch,
    instanceId: storage.instance.instanceId,
    stopping: stopping.signal,
  });
  const onFailure = signInFailures(clock, logger);
  return {
    access: {
      ...oidc,
      served,
      signIn: { provider, clientId, scopes, onFailure },
    },
    [Symbol.dispose]: () => stopping.abort(),
  };
}
