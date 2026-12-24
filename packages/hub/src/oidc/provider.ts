// Scope: the company's one OpenID Connect provider as the Hub uses it: what its
// discovery document names, its cached signing keys, the exchange of a sign-in's
// code, and the check of the ID token. A provider that fails refuses
// new sign-ins only: nothing here reads or ends a session.
import type { HubClock } from "../core/clock.ts";
import { failed, ok, type Outcome } from "../core/outcome.ts";
import { parsePushEndpoint } from "../push/egress.ts";
import {
  checkIdToken,
  type IdTokenFailure,
  keyFor,
  parseIdToken,
  type UnverifiedIdToken,
  type VerifiedPerson,
} from "./id-token.ts";
import {
  createOidcTransport,
  isJsonObject,
  type JsonObject,
  type OidcCallFailure,
  type OidcTransportOptions,
} from "./transport.ts";

/** How long a discovery document or a key set is used, so how long a key the
 * provider removed may still verify. */
const CACHE_LIFETIME_MS = 600_000;
/** How often a token with an unknown key may make the Hub read the keys. */
const UNKNOWN_KEY_REFETCH_MS = 60_000;
/** How long an answer nobody can use stands for the next ones, so that repeated
 * sign-ins never spend the provider's budget on it. A provider that gives no
 * answer has its breaker for that. */
const REFUSED_ANSWER_MS = 30_000;

export type OidcFailure =
  | OidcCallFailure
  | "discovery-issuer-mismatch"
  | "discovery-endpoint-refused"
  /** The provider does not say that it takes an `S256` code challenge. */
  | "pkce-unsupported";

/** The three endpoints the Hub uses. A provider's others are ignored. */
export interface OidcEndpoints {
  readonly authorization: string;
  readonly token: string;
  readonly keys: string;
}

export interface OidcProviderOptions
  extends Omit<OidcTransportOptions, "hosts" | "probeUrl" | "probeAccepts"> {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Hosts other than the issuer's that its endpoints may name. */
  readonly endpointHosts: readonly string[];
}

export interface OidcProvider {
  endpoints(): Promise<Outcome<OidcEndpoints, OidcFailure>>;
  /** Trade a sign-in's code for its ID token. The access token is dropped. */
  exchangeCode(input: {
    readonly code: string;
    readonly codeVerifier: string;
    readonly redirectUri: string;
    /** Ends when the person has left. What other sign-ins share goes on. */
    readonly signal?: AbortSignal;
  }): Promise<Outcome<string, OidcFailure>>;
  verifyIdToken(input: {
    readonly idToken: string;
    /** The lowercase hex SHA-256 of the nonce the sign-in was started with. */
    readonly nonceHash: string;
  }): Promise<Outcome<VerifiedPerson, OidcFailure | IdTokenFailure>>;
}

type Read<Value> = Promise<Outcome<Value, OidcFailure>>;

/** One value read from the provider: kept for a bounded time, and read once
 * for all who ask while the read runs. */
function createCache<Value>(clock: HubClock, read: () => Read<Value>) {
  let held: { readonly value: Value; readonly atMs: number } | undefined;
  let refused:
    | { readonly answer: Outcome<Value, OidcFailure>; readonly atMs: number }
    | undefined;
  let reading: Read<Value> | undefined;

  async function readOnce(): Read<Value> {
    const atMs = clock.monotonicMs();
    if (refused && atMs - refused.atMs < REFUSED_ANSWER_MS)
      return refused.answer;
    const answer = await read();
    refused = undefined;
    if (answer.ok) held = { value: answer.value, atMs };
    else if (answer.failure.code !== "provider-unavailable")
      refused = { answer, atMs };
    return answer;
  }

  return {
    current: (): Value | undefined =>
      held && clock.monotonicMs() - held.atMs < CACHE_LIFETIME_MS
        ? held.value
        : undefined,
    reading: () => reading,
    refresh(): Read<Value> {
      reading ??= readOnce().finally(() => {
        reading = undefined;
      });
      return reading;
    },
  };
}

/** HTTP Basic with form-encoded parts, as RFC 6749, section 2.3.1 has it. */
function basicCredential(clientId: string, clientSecret: string): string {
  const encoded = (value: string) =>
    new URLSearchParams({ v: value }).toString().slice(2);
  const pair = `${encoded(clientId)}:${encoded(clientSecret)}`;
  return `Basic ${Buffer.from(pair).toString("base64")}`;
}

export function createOidcProvider(options: OidcProviderOptions): OidcProvider {
  const { clock, issuer, clientId, clientSecret, endpointHosts } = options;
  const discoveryUrl = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
  const issuerHost = URL.parse(issuer)?.hostname;
  const hosts = new Set(endpointHosts.map((host) => host.toLowerCase()));
  if (issuerHost) hosts.add(issuerHost);
  const transport = createOidcTransport({
    ...options,
    hosts,
    probeUrl: discoveryUrl,
    probeAccepts: (document) => endpointsOf(document).ok,
  });

  /** An endpoint the Hub may use: HTTPS, on a host that was named, any port. */
  function endpoint(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const parsed = parsePushEndpoint(value, false, [...hosts], true);
    return parsed && hosts.has(parsed.hostname) && parsed.url.hash === ""
      ? parsed.url.href
      : undefined;
  }

  /** What a discovery document names, if it is this issuer's and usable. */
  function endpointsOf(
    document: JsonObject,
  ): Outcome<OidcEndpoints, OidcFailure> {
    if (document.issuer !== issuer) return failed("discovery-issuer-mismatch");
    const authorization = endpoint(document.authorization_endpoint);
    const token = endpoint(document.token_endpoint);
    const keys = endpoint(document.jwks_uri);
    if (!authorization || !token || !keys)
      return failed("discovery-endpoint-refused");
    const methods = document.code_challenge_methods_supported;
    return Array.isArray(methods) && methods.includes("S256")
      ? ok({ authorization, token, keys })
      : failed("pkce-unsupported");
  }

  const discovery = createCache(clock, async (): Read<OidcEndpoints> => {
    const answer = await transport.request({ url: discoveryUrl });
    return answer.ok ? endpointsOf(answer.value) : answer;
  });

  async function endpoints(): Read<OidcEndpoints> {
    const current = discovery.current();
    return current ? ok(current) : discovery.refresh();
  }

  const keySet = createCache(clock, async (): Read<readonly JsonObject[]> => {
    const found = await endpoints();
    if (!found.ok) return found;
    const answer = await transport.request({ url: found.value.keys });
    if (!answer.ok) return answer;
    const { keys } = answer.value;
    return Array.isArray(keys)
      ? ok(keys.filter(isJsonObject))
      : failed("answer-invalid");
  });
  /** When the keys were last read for a token whose key was not known. */
  let refetchedAtMs = Number.NEGATIVE_INFINITY;

  /** The key set again, for a key the cached one lacks: at most once a minute,
   * where whoever comes during a read shares it. */
  function refetchKeys(): Read<readonly JsonObject[]> | undefined {
    const reading = keySet.reading();
    if (reading !== undefined) return reading;
    const nowMs = clock.monotonicMs();
    if (nowMs - refetchedAtMs < UNKNOWN_KEY_REFETCH_MS) return undefined;
    refetchedAtMs = nowMs;
    return keySet.refresh();
  }

  async function signingKey(
    token: UnverifiedIdToken,
  ): Promise<Outcome<JsonObject, OidcFailure | IdTokenFailure>> {
    const cached = keySet.current();
    const known = cached && keyFor(token, cached);
    if (known) return ok(known);
    const askedAtMs = clock.monotonicMs();
    const read = await (cached ? refetchKeys() : keySet.refresh());
    if (read && !read.ok) return read;
    const published = read && keyFor(token, read.value);
    if (published) return ok(published);
    // A first read, or one after the cache ended, was this key's read too.
    if (!cached) refetchedAtMs = askedAtMs;
    return failed("key-unknown");
  }

  return {
    endpoints,
    async exchangeCode({ code, codeVerifier, redirectUri, signal }) {
      const found = await endpoints();
      if (!found.ok) return found;
      const answer = await transport.request({
        url: found.value.token,
        signal,
        form: {
          authorization: basicCredential(clientId, clientSecret),
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            code_verifier: codeVerifier,
            redirect_uri: redirectUri,
          }).toString(),
        },
      });
      if (!answer.ok) return answer;
      const { id_token: idToken } = answer.value;
      return typeof idToken === "string"
        ? ok(idToken)
        : failed("answer-invalid");
    },
    async verifyIdToken({ idToken, nonceHash }) {
      const token = parseIdToken(idToken);
      if (!token.ok) return token;
      const key = await signingKey(token.value);
      if (!key.ok) return key;
      return checkIdToken(token.value, key.value, {
        issuer,
        clientId,
        nonceHash,
        nowMs: clock.wallMs(),
      });
    },
  };
}
