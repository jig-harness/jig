// Scope: a fake identity provider behind the outbound port, shaped like an Okta
// organization's own authorization server: its discovery document, its key set,
// its token endpoint, and ID tokens signed with keys made for the test.
import { createHash } from "node:crypto";
import {
  createScriptedClock,
  type ScriptedClock,
} from "../../core/__tests__/scripted-clock.ts";
import { createOidcProvider, type OidcProviderOptions } from "../provider.ts";
import type { RawOidcRequest, RawOidcResponse } from "../transport.ts";

export const ISSUER = "https://acme.okta.example";
export const CLIENT_ID = "0oa1example2client3";
const CLIENT_SECRET = "a secret:with/marks";
const NONCE = "n-0S6_WzA2Mj";
export const NONCE_HASH = createHash("sha256").update(NONCE).digest("hex");
export const SUBJECT = "00u1example2person3";

const encode = (value: unknown) =>
  Buffer.from(
    typeof value === "string" ? value : JSON.stringify(value),
  ).toString("base64url");

interface TestKey {
  readonly published: Record<string, unknown>;
  readonly sign: (signed: string) => Promise<ArrayBuffer>;
}

type KeyParameters =
  | {
      readonly name: "RSASSA-PKCS1-v1_5";
      readonly modulusLength: number;
      readonly publicExponent: Uint8Array<ArrayBuffer>;
      readonly hash: "SHA-256";
    }
  | {
      readonly name: "ECDSA";
      readonly namedCurve: "P-256";
      readonly hash: "SHA-256";
    };

async function testKey(
  parameters: KeyParameters,
  published: Record<string, unknown>,
): Promise<TestKey> {
  const pair = await crypto.subtle.generateKey(parameters, true, [
    "sign",
    "verify",
  ]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const { key_ops: _operations, ext: _extractable, alg: _named, ...rest } = jwk;
  return {
    published: { ...rest, use: "sig", ...published },
    sign: (signed) =>
      crypto.subtle.sign(
        parameters,
        pair.privateKey,
        new TextEncoder().encode(signed),
      ),
  };
}

export const rsaKey = (kid: string, modulusLength = 2_048) =>
  testKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    { kid, alg: "RS256" },
  );

/** A key that does not name its algorithm, as some providers publish them. */
export const ecKey = (kid: string) =>
  testKey({ name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" }, { kid });

export function unsignedParts(
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
): string {
  return `${encode(header)}.${encode(claims)}`;
}

export async function signToken(
  key: TestKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): Promise<string> {
  const signed = unsignedParts(
    { alg: "RS256", kid: key.published.kid, ...header },
    claims,
  );
  return `${signed}.${Buffer.from(await key.sign(signed)).toString("base64url")}`;
}

const answered = (status: number, body: unknown): RawOidcResponse => ({
  status,
  retryAfterHeader: null,
  body: JSON.stringify(body),
});

export async function fakeProvider(options: Partial<OidcProviderOptions> = {}) {
  const clock: ScriptedClock = createScriptedClock();
  const key = await rsaKey("okta-key-1");
  const state = {
    /** Every request that left the Hub. */
    sent: [] as RawOidcRequest[],
    clientRefusals: 0,
    address: "198.51.100.42",
    keys: [key.published] as unknown[],
    discovery: {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth2/v1/authorize`,
      token_endpoint: `${ISSUER}/oauth2/v1/token`,
      userinfo_endpoint: `${ISSUER}/oauth2/v1/userinfo`,
      jwks_uri: `${ISSUER}/oauth2/v1/keys`,
      code_challenge_methods_supported: ["S256"],
      id_token_signing_alg_values_supported: ["RS256"],
    } as Record<string, unknown>,
    token: answered(200, {
      token_type: "Bearer",
      access_token: "opaque",
      id_token: "a.b.c",
    }),
    /** Answers every request instead of the three endpoints, when set. */
    override: undefined as (() => Promise<RawOidcResponse>) | undefined,
  };
  const provider = createOidcProvider({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    endpointHosts: [],
    clock,
    recoveryEpoch: 1,
    instanceId: "hub-1",
    onClientRefused: () => {
      state.clientRefusals += 1;
    },
    lookup: async () => [{ address: state.address, family: 4 }],
    async sendRaw(request) {
      state.sent.push(request);
      if (state.override) return state.override();
      const { pathname } = new URL(request.url);
      if (pathname === "/.well-known/openid-configuration")
        return answered(200, state.discovery);
      if (pathname === "/oauth2/v1/keys")
        return answered(200, { keys: state.keys });
      return state.token;
    },
    ...options,
  });
  const nowSeconds = Math.floor(clock.wallMs() / 1_000);
  /** The claims of an Okta ID token for this sign-in. */
  const claims = {
    sub: SUBJECT,
    name: "Ada Example",
    email: "ada@acme.example",
    ver: 1,
    iss: ISSUER,
    aud: CLIENT_ID,
    iat: nowSeconds,
    exp: nowSeconds + 3_600,
    jti: "ID.example",
    amr: ["pwd"],
    nonce: NONCE,
    groups: ["Jig readers"],
  };
  return {
    provider,
    clock,
    key,
    state,
    claims,
    answer: answered,
    /** The paths asked for, in order. */
    paths: () => state.sent.map(({ url }) => new URL(url).pathname),
    /** Sign the usual claims with changes, and have the Hub check the token. */
    async verify(
      changes: Record<string, unknown> = {},
      signer: TestKey = key,
      header: Record<string, unknown> = {},
    ) {
      return provider.verifyIdToken({
        idToken: await signToken(signer, { ...claims, ...changes }, header),
        nonceHash: NONCE_HASH,
      });
    },
  };
}
