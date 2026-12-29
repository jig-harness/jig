// Scope: the two routes a person signs in through with the company's provider.
// `/auth/login` sends the browser there, and `/auth/callback` takes its answer,
// has the ID token checked and opens the session. They are the only viewer
// routes served without a session, so nothing a request says of itself counts:
// only the cookie of a sign-in this Hub started, and what the provider signed.
import type { OidcFailure, OidcProvider } from "../oidc/provider.ts";
import type { IdTokenFailure } from "../oidc/id-token.ts";
import type { HubHandler, HubReply, HubRequest } from "../server/types.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { companySignIn } from "./company-sign-in.ts";
import { type IdentityContext, secretHash } from "./context.ts";
import { endViewerSessions } from "./end-sessions.ts";
import {
  OTHER_PERSON,
  PAGE_HEADERS,
  type RefusalPage,
  type SignInProblem,
  signInPage,
} from "./refusal-page.ts";
import {
  createSignInFlows,
  FLOW_LIFETIME_MS,
  type TakenFlow,
} from "./sign-in-flows.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

/** What a provider may answer instead of a code (RFC 6749, section 4.1.2.1, and
 * OpenID Connect Core, section 3.1.2.6), and the operator's word for it. */
const PROVIDER_SAID = {
  access_denied: "provider-said-access-denied",
  consent_required: "provider-said-consent-required",
  interaction_required: "provider-said-interaction-required",
  invalid_request: "provider-said-invalid-request",
  invalid_scope: "provider-said-invalid-scope",
  login_required: "provider-said-login-required",
  server_error: "provider-said-server-error",
  temporarily_unavailable: "provider-said-temporarily-unavailable",
  unauthorized_client: "provider-said-unauthorized-client",
  unsupported_response_type: "provider-said-unsupported-response-type",
} as const;
const SOMETHING_ELSE = "provider-said-something-else";

type ProviderRefusal =
  | (typeof PROVIDER_SAID)[keyof typeof PROVIDER_SAID]
  | typeof SOMETHING_ELSE;

/** The word for a refusal. The browser brought it, so only listed ones count. */
const refusalSaid = (error: string | undefined): ProviderRefusal =>
  error !== undefined && Object.hasOwn(PROVIDER_SAID, error)
    ? PROVIDER_SAID[error as keyof typeof PROVIDER_SAID]
    : SOMETHING_ELSE;

/** Why the provider, or its token, let nobody in. */
export type SignInFailure =
  | OidcFailure
  | ProviderRefusal
  | IdTokenFailure
  | "response-issuer-mismatch"
  /** The provider did its part, and this Hub opens no session now. */
  | "hub-quarantined"
  | "hub-paused"
  | "too-many-sign-ins";

export interface OidcSignIn {
  /** One for the whole process: its breaker, budget and caches live in it. */
  readonly provider: OidcProvider;
  readonly clientId: string;
  readonly scopes: readonly string[];
  /** Tells the operator why a sign-in failed. A code the provider refused is
   * the person's failure and not told. */
  readonly onFailure: (failure: SignInFailure) => void;
}

const MAX_RETURN_LENGTH = 2_048;
const ATTRIBUTES = "HttpOnly; Secure; SameSite=Lax; Path=/";

const cookieLine = (name: "flow" | "session", value: string, ageMs: number) =>
  `__Host-jig_${name}=${value}; Max-Age=${Math.floor(ageMs / 1_000)}; ${ATTRIBUTES}`;

/** The dashboard page to go back to: a path of the dashboard itself, or `/`.
 * The path is judged as a browser resolves it, since `/.//host` becomes
 * `//host`. A route of the Hub is no page. */
function returnPath(asked: string | null, origin: string): string {
  if (
    asked === null ||
    asked.length > MAX_RETURN_LENGTH ||
    !/^\/(?!\/)/.test(asked) ||
    /[\\\p{C}]/u.test(asked)
  )
    return "/";
  const url = URL.parse(asked, origin);
  if (url?.origin !== new URL(origin).origin) return "/";
  const path = `${url.pathname}${url.search}${url.hash}`;
  return /^\/(?!\/|(?:auth|feed)(?:[/?#]|$))/i.test(path) ? path : "/";
}

/** A parameter that may be sent once. Sent twice, it is not to be believed. */
function only(query: URLSearchParams, name: string): string | undefined {
  const values = query.getAll(name);
  return values.length === 1 ? values[0] || undefined : undefined;
}

const withCookies = (
  { status, headers, body }: RefusalPage,
  cookies: readonly string[] = [],
): HubReply => ({ status, message: {}, page: { headers, cookies, body } });

const redirect = (location: string, cookies: readonly string[]): HubReply => ({
  status: 303,
  message: {},
  page: { headers: { ...PAGE_HEADERS, Location: location }, cookies, body: "" },
});

export function signInHandlers(
  context: IdentityContext,
  viewers: ViewerSessions,
  signIn: ReturnType<typeof companySignIn>,
): Readonly<Record<string, HubHandler>> {
  const { hub, oidc, dashboardOrigin, now } = context;
  if (!oidc?.signIn) return {};
  const { issuer, signIn: settings } = oidc;
  const { provider, clientId, scopes, onFailure } = settings;
  const flows = createSignInFlows(context);
  const redirectUri = `${dashboardOrigin}/auth/callback`;

  function failedPage(failure: SignInFailure): RefusalPage {
    if (failure === "code-refused") return signInPage("ended");
    onFailure(failure);
    return signInPage(
      failure === "provider-unavailable" || failure === "too-many-sign-ins"
        ? "unavailable"
        : "failed",
    );
  }

  /** `GET /auth/login`: keep a new sign-in, and send the browser away with it.
   * Its place is taken before the provider is asked for anything. */
  const login: HubHandler = async ({ query, cookies, signal }) => {
    const parameters = new URLSearchParams(query);
    const asked = only(parameters, "return") ?? null;
    const flow = flows.start(cookies?.flow, returnPath(asked, dashboardOrigin));
    if (!flow) return withCookies(failedPage("too-many-sign-ins"));
    const { state, nonce, challenge, cookie } = flow;
    const endpoints = await provider.endpoints();
    if (!endpoints.ok || signal.aborted) flows.drop(state);
    signal.throwIfAborted();
    if (!endpoints.ok) {
      return withCookies(failedPage(endpoints.failure.code));
    }
    const url = new URL(endpoints.value.authorization);
    for (const [name, value] of Object.entries({
      response_type: "code",
      response_mode: "query",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: scopes.join(" "),
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
      // The provider asks who it is, though somebody is signed in there.
      ...(parameters.has(OTHER_PERSON) ? { prompt: "login" } : {}),
    }))
      url.searchParams.set(name, value);
    return redirect(url.href, [cookieLine("flow", cookie, FLOW_LIFETIME_MS)]);
  };

  /** End the session the browser came with. When that cannot be recorded, or
   * the browser left and gets no cookie, the new one ends instead. */
  async function replaceSession(
    presented: string | undefined,
    token: string,
    signal: AbortSignal,
  ) {
    try {
      signal.throwIfAborted();
      const before = presented && hub.findSession(secretHash(presented));
      if (before) await endViewerSessions(context, viewers, before, false);
      signal.throwIfAborted();
    } catch (error) {
      const opened = hub.findSession(secretHash(token));
      if (opened) await endViewerSessions(context, viewers, opened, false);
      throw error;
    }
  }

  /** Have the code and its ID token checked, and open the person's session. */
  async function open(
    code: string,
    { codeVerifier, nonceHash, returnTo }: TakenFlow,
    { cookies, signal }: HubRequest,
  ): Promise<HubReply> {
    const exchanged = await provider.exchangeCode({
      code,
      codeVerifier,
      redirectUri,
      signal,
    });
    // A person who left is no failure of the provider, and gets no session.
    signal.throwIfAborted();
    if (!exchanged.ok) return withCookies(failedPage(exchanged.failure.code));
    const idToken = exchanged.value;
    const person = await provider.verifyIdToken({ idToken, nonceHash });
    signal.throwIfAborted();
    if (!person.ok) return withCookies(failedPage(person.failure.code));
    const opened = await signIn(person.value.claims);
    if (!opened.ok) return withCookies(opened.page);
    await replaceSession(cookies?.session, opened.token, signal);
    return redirect(
      `${dashboardOrigin}${returnPath(returnTo, dashboardOrigin)}`,
      [cookieLine("session", opened.token, opened.expiresAtMs - now())],
    );
  }

  async function answered(request: HubRequest): Promise<HubReply> {
    const query = new URLSearchParams(request.query);
    const state = only(query, "state");
    const cookie = request.cookies?.flow;
    const flow = cookie && state ? flows.take(cookie, state) : undefined;
    const refused = (problem: SignInProblem) =>
      withCookies(signInPage(problem));
    if (!flow) return refused("ended");
    if (query.has("iss") && only(query, "iss") !== issuer)
      return withCookies(failedPage("response-issuer-mismatch"));
    const code = only(query, "code");
    if (query.has("error") || !code) {
      onFailure(refusalSaid(only(query, "error")));
      return refused("refused");
    }
    try {
      return await open(code, flow, request);
    } catch (error) {
      // The Hub cannot record a session now, or the access changed meanwhile.
      if (!(error instanceof RequestRefusal)) throw error;
      const { code, status } = error.failure;
      if (status < 500) return refused("failed");
      onFailure(
        code === "quarantine-active" ? "hub-quarantined" : "hub-paused",
      );
      return refused("unavailable");
    }
  }

  /** `GET /auth/callback`: the browser is back with the provider's answer. The
   * flow's cookie goes once no other tab of the browser is signing in. */
  const callback: HubHandler = async (request) => {
    const reply = await answered(request);
    const cookie = request.cookies?.flow;
    if (!cookie || !reply.page || flows.holds(cookie)) return reply;
    const cookies = [...reply.page.cookies, cookieLine("flow", "", 0)];
    return { ...reply, page: { ...reply.page, cookies } };
  };

  return { "auth.login.start": login, "auth.login.callback": callback };
}
