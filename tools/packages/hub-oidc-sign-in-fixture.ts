// Scope: signing in as a browser does, over a whole Hub's real listeners: a fake
// provider that keeps the rules of the code flow, and a browser that keeps
// cookies and follows redirects by hand.
import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import type { GroupGrant } from "../../packages/hub/src/core/viewer/group-access.ts";
import type { SignInFailure } from "../../packages/hub/src/identity/sign-in.ts";
import { oidcPrincipal } from "../../packages/hub/src/identity/viewer-names.ts";
import {
  CLIENT_ID,
  CLIENT_SECRET,
  fakeProvider,
  ISSUER,
  signToken,
} from "../../packages/hub/src/oidc/__tests__/fake-provider.ts";
import { ORIGIN, type TestHub } from "./hub-enrollment-fixture.ts";
import { READERS } from "./hub-oidc-fixture.ts";

export { CLIENT_SECRET, ISSUER };
export const ACCESS_TOKEN = "the-provider's-access-token";
export const CALLBACK = `${ORIGIN}/auth/callback`;

interface Issued {
  readonly nonce: string;
  readonly challenge: string;
  readonly claims: Record<string, unknown>;
}

/** The provider with the page where a person agrees. It hands out a code once
 * and only for the verifier whose challenge came with the sign-in. */
export async function signInProvider(
  groupGrants: readonly GroupGrant[] = [READERS],
) {
  const fake = await fakeProvider();
  const { state, claims, key, answer } = fake;
  const codes = new Map<string, Issued>();
  const failures: SignInFailure[] = [];
  /** What a sign-in at the provider says of the person from now on. */
  const person: Record<string, unknown> = { sub: "ada", groups: ["readers"] };
  const secrets: string[] = [];

  async function tokenAnswer(body: string) {
    const form = new URLSearchParams(body);
    const code = form.get("code") ?? "";
    const issued = codes.get(code);
    codes.delete(code);
    const verifier = form.get("code_verifier") ?? "";
    const challenge = createHash("sha256").update(verifier);
    if (
      !issued ||
      form.get("redirect_uri") !== CALLBACK ||
      challenge.digest("base64url") !== issued.challenge
    )
      return answer(400, { error: "invalid_grant" });
    const idToken = await signToken(key, {
      ...claims,
      ...issued.claims,
      nonce: issued.nonce,
    });
    secrets.push(verifier, idToken);
    return answer(200, {
      token_type: "Bearer",
      access_token: ACCESS_TOKEN,
      id_token: idToken,
    });
  }

  const usual = async () => {
    const request = state.sent.at(-1);
    assert(request);
    const { pathname } = new URL(request.url);
    if (pathname === "/.well-known/openid-configuration")
      return answer(200, state.discovery);
    if (pathname === "/oauth2/v1/keys")
      return answer(200, { keys: state.keys });
    return await tokenAnswer(request.form?.body ?? "");
  };
  state.override = usual;
  const signIn = {
    provider: fake.provider,
    clientId: CLIENT_ID,
    scopes: ["openid", "profile", "email", "groups"],
    onFailure: (failure: SignInFailure) => void failures.push(failure),
  };
  return {
    ...fake,
    usual,
    failures,
    person,
    /** Every secret of the sign-ins so far. */
    secrets,
    oidc: () => ({ issuer: ISSUER, groupClaim: "groups", groupGrants, signIn }),
    name: () => {
      const name = oidcPrincipal(ISSUER, String(person.sub));
      assert(name);
      return name;
    },
    /** The person agrees, and the provider sends the browser back. */
    agree(authorization: string, changed: Record<string, string> = {}): string {
      const { searchParams } = new URL(authorization);
      const code = `code-${randomUUID()}`;
      codes.set(code, {
        nonce: searchParams.get("nonce") ?? "",
        challenge: searchParams.get("code_challenge") ?? "",
        claims: { ...person },
      });
      secrets.push(code);
      const query = new URLSearchParams({
        code,
        state: searchParams.get("state") ?? "",
        iss: ISSUER,
        ...changed,
      });
      return `/auth/callback?${query}`;
    },
  };
}

export type SignInProvider = Awaited<ReturnType<typeof signInProvider>>;

export interface Seen {
  readonly status: number;
  readonly location: string | null;
  readonly headers: Headers;
  readonly setCookies: readonly string[];
  readonly body: string;
}

export type Reach = (path: string, init: RequestInit) => Promise<Response>;

/** A browser of its own, which starts with no cookies. It opens the Hub's
 * `auth` listener itself, or whatever `reach` stands before it. */
export function newBrowser(
  hub: TestHub,
  reach: Reach = (path, init) =>
    fetch(`${hub.listeners.auth?.origin}${path}`, init),
) {
  const jar = new Map<string, string>();
  const seen: Seen[] = [];

  function keep(line: string) {
    const [pair = "", ...attributes] = line.split("; ");
    const [name = "", value = ""] = pair.split("=");
    // What a browser asks of a `__Host-` cookie, and what this Hub promises.
    assert.deepEqual(
      attributes.filter((attribute) => !attribute.startsWith("Max-Age")),
      ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"],
    );
    assert(name.startsWith("__Host-"));
    if (attributes.includes("Max-Age=0")) jar.delete(name);
    else jar.set(name, value);
  }

  async function send(
    path: string,
    headers: Record<string, string>,
    more: RequestInit = {},
  ): Promise<Seen> {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`);
    const response = await reach(path, {
      ...more,
      redirect: "manual",
      headers: {
        ...(cookie.length ? { Cookie: cookie.join("; ") } : {}),
        ...headers,
      },
    });
    const setCookies = response.headers.getSetCookie();
    for (const line of setCookies) keep(line);
    const answer = {
      status: response.status,
      location: response.headers.get("location"),
      headers: response.headers,
      setCookies,
      body: await response.text(),
    };
    seen.push(answer);
    return answer;
  }

  const get = (path: string, headers: Record<string, string> = {}) =>
    send(path, headers);
  const post = (
    path: string,
    message?: object,
    headers: Record<string, string> = {},
  ) =>
    send(
      path,
      {
        ...(message ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      { method: "POST", ...(message ? { body: JSON.stringify(message) } : {}) },
    );

  /** Start at the Hub and return the provider's address it names. */
  async function login(returnTo?: string): Promise<string> {
    const query =
      returnTo === undefined
        ? ""
        : `?${new URLSearchParams({ return: returnTo })}`;
    const { status, location, body } = await get(`/auth/login${query}`);
    assert.equal(status, 303, body);
    assert(location);
    return location;
  }

  return {
    jar,
    /** Every answer so far. */
    seen,
    get,
    post,
    login,
    session: () => jar.get("__Host-jig_session"),
    async signIn(provider: SignInProvider, returnTo?: string) {
      return await get(provider.agree(await login(returnTo)));
    },
  };
}
