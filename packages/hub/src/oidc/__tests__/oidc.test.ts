// Scope: the company sign-in's core against a fake provider: what verifies, and
// that everything else fails closed for its own reason.
import { describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { failed } from "../../core/outcome.ts";
import {
  CLIENT_ID,
  ecKey,
  fakeProvider,
  ISSUER,
  NONCE_HASH,
  rsaKey,
  signToken,
  SUBJECT,
  unsignedParts,
} from "./fake-provider.ts";

const DISCOVERY = "/.well-known/openid-configuration";
const KEYS = "/oauth2/v1/keys";
const TOKEN = "/oauth2/v1/token";
const CODE = {
  code: "one-time-code",
  codeVerifier: "verifier",
  redirectUri: "https://hub.example/auth/callback",
};

describe("an ID token that verifies", () => {
  test("Okta-shaped discovery, key set and RS256 token name the person", async () => {
    const { provider, verify, claims, paths } = await fakeProvider();
    expect(await provider.endpoints()).toEqual({
      ok: true,
      value: {
        authorization: `${ISSUER}/oauth2/v1/authorize`,
        token: `${ISSUER}${TOKEN}`,
        keys: `${ISSUER}${KEYS}`,
      },
    });
    const digest = createHash("sha256")
      .update(ISSUER)
      .update(Uint8Array.of(0))
      .update(SUBJECT)
      .digest("hex");
    expect(await verify()).toEqual({
      ok: true,
      value: { principalId: `oidc:${digest}`, claims },
    });
    expect((await verify()).ok).toBe(true);
    expect(paths()).toEqual([DISCOVERY, KEYS]);
  });

  test("ES256 verifies with a key that names no algorithm", async () => {
    const { verify, state } = await fakeProvider();
    const key = await ecKey("ec-1");
    state.keys = [key.published];
    expect((await verify({}, key, { alg: "ES256" })).ok).toBe(true);
  });

  test("a key published for verifying verifies", async () => {
    const { verify, state, key } = await fakeProvider();
    state.keys = [{ ...key.published, key_ops: ["verify"] }];
    expect((await verify()).ok).toBe(true);
  });

  test("an audience list with only the client, and an authorized party equal to it, verify", async () => {
    const { verify } = await fakeProvider();
    expect((await verify({ aud: [CLIENT_ID], azp: CLIENT_ID })).ok).toBe(true);
  });

  test("times within 60 seconds of skew verify", async () => {
    const { verify, claims } = await fakeProvider();
    const { iat } = claims;
    expect((await verify({ exp: iat - 59 })).ok).toBe(true);
    expect((await verify({ iat: iat + 59, nbf: iat + 59 })).ok).toBe(true);
  });
});

describe("a token that is refused", () => {
  test("wrong issuer", async () => {
    const { verify } = await fakeProvider();
    expect(await verify({ iss: `${ISSUER}/` })).toEqual(
      failed("issuer-mismatch"),
    );
  });

  test("wrong audience", async () => {
    const { verify } = await fakeProvider();
    expect(await verify({ aud: "another-client" })).toEqual(
      failed("audience-mismatch"),
    );
  });

  test("an audience list with an extra value", async () => {
    const { verify } = await fakeProvider();
    expect(await verify({ aud: [CLIENT_ID, "another-client"] })).toEqual(
      failed("audience-mismatch"),
    );
  });

  test("another authorized party", async () => {
    const { verify } = await fakeProvider();
    expect(await verify({ azp: "another-client" })).toEqual(
      failed("audience-mismatch"),
    );
  });

  test("expired", async () => {
    const { verify, claims } = await fakeProvider();
    expect(await verify({ exp: claims.iat - 60 })).toEqual(
      failed("token-expired"),
    );
  });

  test("not yet valid, or issued in the future", async () => {
    const { verify, claims } = await fakeProvider();
    for (const early of [{ nbf: claims.iat + 61 }, { iat: claims.iat + 61 }])
      expect(await verify(early)).toEqual(failed("token-not-yet-valid"));
  });

  test("no expiry", async () => {
    const { verify } = await fakeProvider();
    expect(await verify({ exp: undefined })).toEqual(failed("token-malformed"));
  });

  test("wrong nonce, or none", async () => {
    const { verify } = await fakeProvider();
    for (const nonce of ["another-nonce", undefined])
      expect(await verify({ nonce })).toEqual(failed("nonce-mismatch"));
  });

  test("no subject", async () => {
    const { verify } = await fakeProvider();
    expect(await verify({ sub: "" })).toEqual(failed("subject-invalid"));
  });

  test("a header that names an extension the Hub must understand", async () => {
    const { verify, key } = await fakeProvider();
    for (const crit of [["b64"], [], null])
      expect(await verify({}, key, { crit })).toEqual(
        failed("token-malformed"),
      );
  });

  test("alg none", async () => {
    const { provider, claims, key } = await fakeProvider();
    const header = { alg: "none", kid: key.published.kid };
    const idToken = `${unsignedParts(header, claims)}.`;
    expect(
      await provider.verifyIdToken({ idToken, nonceHash: NONCE_HASH }),
    ).toEqual(failed("algorithm-refused"));
  });

  test("an HS256 token keyed with the published key", async () => {
    const { provider, claims, key } = await fakeProvider();
    const header = { alg: "HS256", kid: key.published.kid };
    const signed = unsignedParts(header, claims);
    const signature = createHmac("sha256", String(key.published.n))
      .update(signed)
      .digest("base64url");
    expect(
      await provider.verifyIdToken({
        idToken: `${signed}.${signature}`,
        nonceHash: NONCE_HASH,
      }),
    ).toEqual(failed("algorithm-refused"));
  });

  test("signed by another key under a published kid", async () => {
    const { verify } = await fakeProvider();
    expect(await verify({}, await rsaKey("okta-key-1"))).toEqual(
      failed("signature-invalid"),
    );
  });

  test("an RSA key shorter than 2048 bits", async () => {
    const { verify, state } = await fakeProvider();
    const key = await rsaKey("short", 1_024);
    state.keys = [key.published];
    expect(await verify({}, key)).toEqual(failed("signature-invalid"));
  });

  test("a key that names another algorithm, or another use", async () => {
    for (const other of [{ alg: "RS512" }, { use: "enc" }]) {
      const { verify, state, key } = await fakeProvider();
      state.keys = [{ ...key.published, ...other }];
      expect(await verify()).toEqual(failed("key-unknown"));
    }
  });

  test.each([[["sign"]], [[]], ["verify"], [null]])(
    "a key whose operations are %j, so not verifying",
    async (operations) => {
      const { verify, state, key } = await fakeProvider();
      state.keys = [{ ...key.published, key_ops: operations }];
      expect(await verify()).toEqual(failed("key-unknown"));
    },
  );
});

describe("the key set", () => {
  test("a newly published key is accepted after one fetch", async () => {
    const { provider, verify, state, paths, key, claims } =
      await fakeProvider();
    expect((await verify()).ok).toBe(true);
    const next = await rsaKey("okta-key-2");
    state.keys = [key.published, next.published];
    const idToken = await signToken(next, claims);
    const signIn = () =>
      provider.verifyIdToken({ idToken, nonceHash: NONCE_HASH });
    // Two sign-ins at once share the one fetch.
    const both = await Promise.all([signIn(), signIn()]);
    expect(both.map(({ ok }) => ok)).toEqual([true, true]);
    expect(paths()).toEqual([DISCOVERY, KEYS, KEYS]);
  });

  test("a kid still unknown after one refetch is refused, and asks again only after a minute", async () => {
    const { verify, clock, paths } = await fakeProvider();
    await verify();
    const unknown = await rsaKey("unpublished");
    expect(await verify({}, unknown)).toEqual(failed("key-unknown"));
    expect(paths()).toEqual([DISCOVERY, KEYS, KEYS]);
    await clock.advance(59_000);
    expect(await verify({}, unknown)).toEqual(failed("key-unknown"));
    expect(paths()).toHaveLength(3);
    await clock.advance(1_000);
    expect(await verify({}, unknown)).toEqual(failed("key-unknown"));
    expect(paths()).toHaveLength(4);
  });

  test.each([
    ["no set was read yet", false],
    ["the cached set has ended", true],
  ])(
    "a kid unknown to a set read when %s asks again only after a minute",
    async (_when, readBefore) => {
      const { verify, clock, paths } = await fakeProvider();
      if (readBefore) {
        await verify();
        await clock.advance(600_000);
      }
      const unknown = await rsaKey("unpublished");
      expect(await verify({}, unknown)).toEqual(failed("key-unknown"));
      const read = paths().length;
      expect(await verify({}, unknown)).toEqual(failed("key-unknown"));
      await clock.advance(59_000);
      expect(await verify({}, unknown)).toEqual(failed("key-unknown"));
      expect(paths()).toHaveLength(read);
      expect((await verify()).ok).toBe(true);
      await clock.advance(1_000);
      expect(await verify({}, unknown)).toEqual(failed("key-unknown"));
      expect(paths().slice(read)).toEqual([KEYS]);
    },
  );

  test("a removed key is refused once the cached set has ended", async () => {
    const { verify, state, clock } = await fakeProvider();
    expect((await verify()).ok).toBe(true);
    state.keys = [(await rsaKey("okta-key-2")).published];
    await clock.advance(600_000);
    expect(await verify()).toEqual(failed("key-unknown"));
  });

  test("an ended set is not used when the provider fails", async () => {
    const { verify, state, clock, answer } = await fakeProvider();
    expect((await verify()).ok).toBe(true);
    state.override = async () => answer(503, {});
    expect((await verify()).ok).toBe(true);
    await clock.advance(600_000);
    expect(await verify()).toEqual(failed("provider-unavailable"));
  });
});

describe("the discovery document", () => {
  test("an issuer that differs is refused", async () => {
    const { provider, state } = await fakeProvider();
    state.discovery.issuer = `${ISSUER}/`;
    expect(await provider.endpoints()).toEqual(
      failed("discovery-issuer-mismatch"),
    );
  });

  test.each(["authorization_endpoint", "token_endpoint", "jwks_uri"])(
    "%s must be HTTPS on a named host",
    async (name) => {
      for (const url of [
        "http://acme.okta.example/x",
        "https://elsewhere.example/x",
        // A host Web Push may send to is not one of the provider's.
        "https://fcm.googleapis.com/x",
        undefined,
      ]) {
        const { provider, state } = await fakeProvider();
        state.discovery[name] = url;
        expect(await provider.endpoints()).toEqual(
          failed("discovery-endpoint-refused"),
        );
      }
    },
  );

  test("a provider that does not list S256 is refused", async () => {
    for (const methods of [undefined, ["plain"], "S256"]) {
      const { provider, state } = await fakeProvider();
      state.discovery.code_challenge_methods_supported = methods;
      expect(await provider.endpoints()).toEqual(failed("pkce-unsupported"));
    }
  });

  test("an answer nobody can use is asked for again only after half a minute", async () => {
    const { provider, verify, state, clock, answer, paths } =
      await fakeProvider();
    state.override = async () => answer(404, {});
    for (let ask = 0; ask < 700; ask += 1)
      expect(await provider.endpoints()).toEqual(failed("request-refused"));
    expect(paths()).toEqual([DISCOVERY]);
    state.override = undefined;
    await clock.advance(30_000);
    expect((await provider.endpoints()).ok).toBe(true);
    state.override = async () => answer(404, {});
    for (let ask = 0; ask < 3; ask += 1)
      expect(await verify()).toEqual(failed("request-refused"));
    expect(paths()).toEqual([DISCOVERY, DISCOVERY, KEYS]);
    state.override = undefined;
    await clock.advance(30_000);
    expect((await verify()).ok).toBe(true);
  });

  test("an endpoint may be on a host the settings name; an unused one may be anywhere", async () => {
    const { provider, state } = await fakeProvider({
      endpointHosts: ["keys.example"],
    });
    state.discovery.jwks_uri = "https://keys.example/set";
    state.discovery.userinfo_endpoint = "http://elsewhere.example/";
    expect((await provider.endpoints()).ok).toBe(true);
  });

  test("the issuer and a named host may use another port", async () => {
    const issuer = `${ISSUER}:8443`;
    const { provider, verify, state } = await fakeProvider({
      issuer,
      endpointHosts: ["keys.example"],
    });
    Object.assign(state.discovery, {
      issuer,
      authorization_endpoint: `${issuer}/oauth2/v1/authorize`,
      token_endpoint: `${issuer}${TOKEN}`,
      jwks_uri: `https://keys.example:9443${KEYS}`,
    });
    expect((await verify({ iss: issuer })).ok).toBe(true);
    expect((await provider.exchangeCode(CODE)).ok).toBe(true);
    expect(
      state.sent.map(({ pinned }) => [pinned.hostname, pinned.port]),
    ).toEqual([
      ["acme.okta.example", 8443],
      ["keys.example", 9443],
      ["acme.okta.example", 8443],
    ]);
  });

  test("another port admits no other host and no private address", async () => {
    const issuer = `${ISSUER}:8443`;
    const { provider, state, clock } = await fakeProvider({ issuer });
    state.discovery.issuer = issuer;
    state.discovery.jwks_uri = "https://elsewhere.example:8443/x";
    expect(await provider.endpoints()).toEqual(
      failed("discovery-endpoint-refused"),
    );
    state.address = "10.0.0.5";
    await clock.advance(30_000);
    expect(await provider.endpoints()).toEqual(failed("address-refused"));
    expect(state.sent).toHaveLength(1);
  });
});

describe("calls to the provider", () => {
  test.each(["10.0.0.5", "127.0.0.1", "100.64.0.10", "169.254.169.254"])(
    "a provider at %s is refused and gets no request",
    async (address) => {
      const { provider, state } = await fakeProvider();
      state.address = address;
      expect(await provider.endpoints()).toEqual(failed("address-refused"));
      expect(state.sent).toEqual([]);
    },
  );

  test("the request goes to the address that was checked", async () => {
    const { provider, state } = await fakeProvider();
    await provider.endpoints();
    expect(state.sent[0]?.pinned).toMatchObject({
      address: "198.51.100.42",
      hostname: "acme.okta.example",
      port: 443,
    });
  });

  test("a redirect is refused", async () => {
    const { provider, state, answer } = await fakeProvider();
    state.override = async () => answer(302, {});
    expect(await provider.endpoints()).toEqual(failed("redirect-refused"));
    expect(state.sent).toHaveLength(1);
  });

  test("an answer that is too long or not an object is refused", async () => {
    for (const body of [null, "[]", "<html>"]) {
      const { provider, state } = await fakeProvider();
      state.override = async () => ({
        status: 200,
        retryAfterHeader: null,
        body,
      });
      expect(await provider.endpoints()).toEqual(failed("answer-invalid"));
    }
  });

  test("a failing provider is held, then asked again by one cheap read", async () => {
    const { provider, state, clock, answer, paths } = await fakeProvider();
    state.override = async () => answer(500, {});
    expect(await provider.endpoints()).toEqual(failed("provider-unavailable"));
    state.override = undefined;
    expect(await provider.endpoints()).toEqual(failed("provider-unavailable"));
    expect(paths()).toHaveLength(1);
    await clock.advance(60_000);
    expect((await provider.endpoints()).ok).toBe(true);
    expect(paths()).toEqual([DISCOVERY, DISCOVERY, DISCOVERY]);
  });

  test.each([
    ["an error page", 404, "{}"],
    ["no JSON", 200, "<html>"],
    ["a redirect", 302, "{}"],
    [
      "another issuer",
      200,
      JSON.stringify({ issuer: "https://other.example" }),
    ],
    ["no endpoints", 200, JSON.stringify({ issuer: ISSUER })],
  ])(
    "a held provider whose recovery check gets %s stays held",
    async (_what, status, body) => {
      const { provider, state, clock, answer } = await fakeProvider();
      state.override = async () => answer(500, {});
      await provider.endpoints();
      state.override = async () => ({ status, retryAfterHeader: null, body });
      await clock.advance(60_000);
      for (let ask = 0; ask < 2; ask += 1)
        expect(await provider.endpoints()).toEqual(
          failed("provider-unavailable"),
        );
      // The failed call and the one check: the hold let nothing else out.
      expect(state.sent).toHaveLength(2);
      state.override = undefined;
      await clock.advance(60_000);
      expect((await provider.endpoints()).ok).toBe(true);
    },
  );

  test("a provider that never answers is given up on and held", async () => {
    const { provider, state, clock } = await fakeProvider();
    const asked = Promise.withResolvers<void>();
    state.override = () => {
      asked.resolve();
      return new Promise(() => undefined);
    };
    const waiting = provider.endpoints();
    await asked.promise;
    await clock.advance(8_000);
    expect(await waiting).toEqual(failed("provider-unavailable"));
    expect(await provider.endpoints()).toEqual(failed("provider-unavailable"));
    expect(state.sent).toHaveLength(1);
  });
});

describe("the exchange of a code", () => {
  test("sends the code, the verifier and the client's credential, and returns the ID token", async () => {
    const { provider, state, paths } = await fakeProvider();
    expect(await provider.exchangeCode(CODE)).toEqual({
      ok: true,
      value: "a.b.c",
    });
    expect(paths()).toEqual([DISCOVERY, TOKEN]);
    const form = state.sent[1]?.form;
    expect(Object.fromEntries(new URLSearchParams(form?.body))).toEqual({
      grant_type: "authorization_code",
      code: CODE.code,
      code_verifier: CODE.codeVerifier,
      redirect_uri: CODE.redirectUri,
    });
    expect(form?.authorization).toBe(
      `Basic ${btoa(`${CLIENT_ID}:a+secret%3Awith%2Fmarks`)}`,
    );
  });

  test("refused codes never open the breaker, whatever status carries them", async () => {
    const { provider, state, answer, paths } = await fakeProvider();
    for (const status of [400, 400, 400, 400, 500, 200]) {
      state.token = answer(status, { error: "invalid_grant" });
      expect(await provider.exchangeCode(CODE)).toEqual(failed("code-refused"));
    }
    state.token = answer(200, { id_token: "a.b.c" });
    expect((await provider.exchangeCode(CODE)).ok).toBe(true);
    expect(paths().filter((path) => path === TOKEN)).toHaveLength(7);
  });

  // Keycloak calls a wrong secret `unauthorized_client`.
  test.each([
    [401, "invalid_client"],
    [200, "invalid_client"],
    [401, "unauthorized_client"],
  ])(
    "a refused client answered with %d and %s is told apart",
    async (status, error) => {
      const { provider, state, answer } = await fakeProvider();
      state.token = answer(status, { error });
      expect(await provider.exchangeCode(CODE)).toEqual(
        failed("client-refused"),
      );
    },
  );

  test("an answer that names an error yields no ID token", async () => {
    const { provider, state, answer } = await fakeProvider();
    for (const [error, failure] of [
      ["invalid_grant", "code-refused"],
      ["access_denied", "request-refused"],
    ] as const) {
      state.token = answer(200, { error, id_token: "a.b.c" });
      expect(await provider.exchangeCode(CODE)).toEqual(failed(failure));
    }
  });
});
