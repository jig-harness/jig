import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import {
  createHubReplySigner,
  hostContentDigestMatches,
  hostSignatureIsCurrent,
  hostSignatureNonce,
  parseHostSignature,
  verifyHostSignature,
} from "../../packages/hub/src/server/signatures.ts";
import {
  createHubClient,
  type SignedOptions,
} from "../../packages/protocol/src/hub-client.ts";
import {
  type EffectRefusedReply,
  isEffectRefusedReply,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  keyFingerprint,
  wirePublicKey,
} from "../../packages/protocol/src/host-proof.ts";

const host = generateKeyPairSync("ed25519");
const hub = generateKeyPairSync("ed25519");
const body = Buffer.from('{ "payload": "café" }\n');
const digest = createHash("sha256").update(body).digest();
const nonce = Buffer.alloc(16, 7).toString("base64url");
const createdSec = 1_765_900_000;
const expiresSec = createdSec + 60;
const target = {
  method: "POST",
  authority: "Hub.Example:443",
  scheme: "https",
  path: "/v1/status",
  query: "?cursor=a%2Bb&limit=1",
} as const;
const signedHeaders = {
  "content-digest": `sha-256=:${digest.toString("base64")}:`,
  "x-jig-instance-id": "hub-test",
  "x-jig-credential-id": "test-key",
  "x-jig-incarnation": "boot-1",
  "x-jig-authority-generation": "5",
  "x-jig-recovery-epoch": "2",
};
const componentValues: Record<string, string> = {
  "@method": "POST",
  "@path": "/v1/status",
  "@authority": "hub.example",
  "@query": "?cursor=a%2Bb&limit=1",
  ...signedHeaders,
};
const parameters = `;nonce="${nonce}";expires=${expiresSec};keyid="test-key";created=${createdSec};alg="ed25519"`;

function requestHeaders(signatureParams = parameters): Headers {
  const components = Object.keys(componentValues).map((name) => `"${name}"`);
  const input = `(${components.join(" ")})${signatureParams}`;
  const base = [
    ...components.map(
      (component) => `${component}: ${componentValues[component.slice(1, -1)]}`,
    ),
    `"@signature-params": ${input}`,
  ].join("\n");
  return new Headers({
    ...signedHeaders,
    "signature-input": `jig=${input}`,
    signature: `jig=:${sign(null, Buffer.from(base), host.privateKey).toString("base64")}:`,
  });
}

function parsedProof(headers: Headers) {
  const parsed = parseHostSignature(headers);
  if (!parsed.ok) {
    throw new Error(`The signed test request failed to parse: ${parsed.code}`);
  }
  return parsed.proof;
}

test("verifies the Jig RFC 9421 profile over the body and literal request target", () => {
  const headers = requestHeaders();
  const proof = parsedProof(headers);

  expect(hostContentDigestMatches(proof, body)).toBe(true);
  expect(
    hostContentDigestMatches(proof, Buffer.from('{"payload":"café"}')),
  ).toBe(false);
  expect(verifyHostSignature(proof, target, headers, host.publicKey)).toBe(
    true,
  );
  for (const changed of [
    { ...target, method: "post" },
    { ...target, authority: "other.example" },
    { ...target, path: "/v1/other" },
    { ...target, query: "?cursor=a+b&limit=1" },
    { ...target, query: "?limit=1&cursor=a%2Bb" },
  ]) {
    expect(verifyHostSignature(proof, changed, headers, host.publicKey)).toBe(
      false,
    );
  }
  expect(verifyHostSignature(proof, target, headers, hub.publicKey)).toBe(
    false,
  );
  headers.set("X-Jig-Authority-Generation", "6");
  expect(verifyHostSignature(proof, target, headers, host.publicKey)).toBe(
    false,
  );
});

test("reconstructs the canonical ordered signature metadata", () => {
  const headers = requestHeaders();
  headers.set(
    "Signature-Input",
    headers
      .get("Signature-Input")
      ?.replace('("@method" ', '(  "@method"  ')
      .replace(";expires=", ";  expires=0") ?? "",
  );
  const proof = parsedProof(headers);
  expect(
    verifyHostSignature(
      proof,
      { ...target, authority: "HUB.EXAMPLE:0443" },
      headers,
      host.publicKey,
    ),
  ).toBe(true);
});

test("requires the signed key identifier and Ed25519 algorithm", () => {
  for (const mismatch of [
    parameters.replace('keyid="test-key"', 'keyid="other-key"'),
    parameters.replace('alg="ed25519"', 'alg="rsa-pss-sha512"'),
  ]) {
    const headers = requestHeaders(mismatch);
    expect(
      verifyHostSignature(
        parsedProof(headers),
        target,
        headers,
        host.publicKey,
      ),
    ).toBe(false);
  }
});

test("accepts the exact skew boundaries and retains the nonce through the last valid ms", () => {
  const proof = parsedProof(requestHeaders());
  const firstMs = (createdSec - 30) * 1000;
  const lastMs = (expiresSec + 30) * 1000;
  expect(proof.retainUntilAtMs).toBe(lastMs);
  expect(hostSignatureIsCurrent(proof, firstMs - 1)).toBe(false);
  expect(hostSignatureIsCurrent(proof, firstMs)).toBe(true);
  expect(hostSignatureIsCurrent(proof, lastMs)).toBe(true);
  expect(hostSignatureIsCurrent(proof, lastMs + 1)).toBe(false);

  for (const expiry of [createdSec, expiresSec + 1]) {
    const headers = requestHeaders(
      parameters.replace(`expires=${expiresSec}`, `expires=${expiry}`),
    );
    expect(
      hostSignatureIsCurrent(parsedProof(headers), createdSec * 1000),
    ).toBe(false);
  }
});

test.each([
  ['"@method"', "@method"],
  ['"@method"', '"@method";req'],
  ['"@query"', '"@path"'],
  ['"@query" ', ""],
  [`created=${createdSec}`, "created=9999999999999999"],
  [';alg="ed25519"', ';alg="ed25519";alg="ed25519"'],
  [';alg="ed25519"', ';alg="ed25519", other=?1'],
  [';alg="ed25519"', ';alg="ed25519" trailing'],
  [`nonce="${nonce}"`, 'nonce="c2hvcnQ"'],
  [`nonce="${nonce}"`, `nonce="${"a".repeat(87)}"`],
  [`nonce="${nonce}"`, `nonce="${nonce.slice(0, -1)}x"`],
])(
  "rejects an invalid Signature-Input substitution of %s with %s",
  (from, to) => {
    const headers = requestHeaders();
    headers.set(
      "Signature-Input",
      headers.get("Signature-Input")?.replace(from, to) ?? "",
    );
    expect(parseHostSignature(headers)).toEqual({
      ok: false,
      code: "invalid-request",
    });
    expect(hostSignatureNonce(headers)).toBeUndefined();
  },
);

test("rejects malformed and missing proof headers without losing unique reply correlation", () => {
  const headers = requestHeaders();
  expect(hostSignatureNonce(headers)).toBe(nonce);
  headers.set("Signature", "jig=:AA==:");
  expect(parseHostSignature(headers)).toEqual({
    ok: false,
    code: "invalid-request",
  });
  expect(hostSignatureNonce(headers)).toBe(nonce);
  headers.delete("Signature");
  expect(parseHostSignature(headers)).toEqual({
    ok: false,
    code: "signature-invalid",
  });

  const wrongDigest = requestHeaders();
  wrongDigest.set("Content-Digest", "sha-256=:AA==:");
  expect(parseHostSignature(wrongDigest)).toEqual({
    ok: false,
    code: "invalid-request",
  });
});

test("the pinned client requires HTTP 200 for a signed success reply", async () => {
  const instanceId = "hub-test";
  const signReply = createHubReplySigner(hub.privateKey);
  let status = 200;
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const {
        id,
        payload: { challenge },
      } = (await request.json()) as {
        id: string;
        payload: { challenge: string };
      };
      const replyBody = Buffer.from(
        JSON.stringify({
          kind: "epoch.current",
          v: 1,
          id: "reply",
          replyTo: id,
          payload: {
            instanceId,
            recoveryEpoch: 2,
            quarantineActive: false,
            quarantineEndsAtMs: 0,
            issuedAtMs: 100,
            challenge,
          },
        }),
      );
      const headers = new Headers();
      signReply(headers, {
        instanceId,
        recoveryEpoch: 2,
        nonce: challenge,
        kind: "epoch.current",
        version: 1,
        status,
        body: replyBody,
      });
      return new Response(new Uint8Array(replyBody), { headers, status });
    },
  });
  const client = createHubClient(
    {
      hubUrl: server.url.origin,
      instanceId,
      hubKeyFingerprint: keyFingerprint(wirePublicKey(hub.publicKey)),
    },
    { now: () => 100 },
  );
  expect(await client.fetchEpoch()).toMatchObject({ recoveryEpoch: 2 });
  status = 503;
  await expect(client.fetchEpoch()).rejects.toMatchObject({
    code: "unverified-reply",
  });
});

test("an unsigned refusal is never trusted, and names a pause of the hub", async () => {
  let code = "recovery-paused";
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json(
        {
          kind: "error",
          v: 1,
          id: "reply",
          payload: { code, reason: "Trust me: \u001b[31m", retryMs: 5 },
        },
        { status: 503 },
      ),
  });
  const client = createHubClient(
    {
      hubUrl: server.url.origin,
      instanceId: "hub-test",
      hubKeyFingerprint: keyFingerprint(wirePublicKey(hub.publicKey)),
    },
    { now: () => 100 },
  );
  const refusal = () =>
    client.fetchEpoch().then(
      () => undefined,
      (error) => [error.code, error.message, error.retryMs],
    );
  const [kind, message, retryMs] = (await refusal()) ?? [];
  expect([kind, retryMs]).toEqual(["unverified-reply", undefined]);
  expect(message).toContain("the hub is paused (recovery-paused)");
  expect(message).not.toMatch(/Trust|another key/);
  code = "hub-busy";
  expect((await refusal())?.[1]).toContain("it is not signed");
  expect((await refusal())?.[1]).not.toContain("paused");
});

test.each([
  [403, "grant-stale"],
  [409, "stale-revision"],
] as const)(
  "the pinned client delivers a signed HTTP %i effect refusal its caller expects",
  async (status, code) => {
    const instanceId = "hub-test";
    const reply: EffectRefusedReply = {
      kind: "effect.refused",
      v: 1,
      id: "reply",
      replyTo: "reserve",
      payload: {
        workId: "work",
        attempt: 1,
        expectedEvidenceRevision: 1,
        currentEvidenceRevision: 2,
        code,
      },
    };
    const body = Buffer.from(JSON.stringify(reply));
    const signReply = createHubReplySigner(hub.privateKey);
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const requestNonce = hostSignatureNonce(request.headers);
        if (!requestNonce) throw new Error("Missing host request nonce");
        const headers = new Headers();
        signReply(headers, {
          instanceId,
          recoveryEpoch: 2,
          nonce: requestNonce,
          kind: reply.kind,
          version: reply.v,
          status,
          body,
        });
        return new Response(new Uint8Array(body), { headers, status });
      },
    });
    const client = createHubClient(
      {
        hubUrl: server.url.origin,
        instanceId,
        hubKeyFingerprint: keyFingerprint(wirePublicKey(hub.publicKey)),
      },
      { now: () => 100 },
    );
    const signer = {
      credentialId: "test-key",
      incarnation: "boot-1",
      authorityGeneration: 1,
      key: host.privateKey,
    };
    const ask = (options?: SignedOptions) =>
      client.signed(
        "/v1/effect/reserve",
        { id: reply.replyTo },
        signer,
        isEffectRefusedReply,
        options,
      );
    expect(await ask({ refusal: isEffectRefusedReply })).toEqual(reply);
    await expect(ask()).rejects.toMatchObject({ code: "unverified-reply" });
  },
);

test("signs a reply over its transmitted bytes, status and correlation fields", () => {
  const replyBody = Buffer.from(
    '{ "kind": "error", "meta": {"retryMs": 1500} }\n',
  );
  const replyDigest = createHash("sha256").update(replyBody).digest();
  const headers = new Headers();
  createHubReplySigner(hub.privateKey)(headers, {
    instanceId: "hub-test",
    recoveryEpoch: 2,
    nonce,
    kind: "error",
    version: 1,
    status: 503,
    body: replyBody,
  });
  expect(Object.fromEntries(headers)).toMatchObject({
    "content-digest": `sha-256=:${replyDigest.toString("base64")}:`,
    "x-jig-instance-id": "hub-test",
    "x-jig-recovery-epoch": "2",
    "x-jig-nonce": nonce,
    "x-jig-op": "error",
    "x-jig-version": "1",
    "x-jig-public-key": hub.publicKey.export({ format: "jwk" }).x,
  });
  const prefix = `jig-hub-reply-v1\nhub-test\n2\n${nonce}\nerror\n1\n503\n`;
  const signature = Buffer.from(
    headers.get("X-Jig-Signature") ?? "",
    "base64url",
  );
  expect(signature.length).toBe(64);
  expect(
    verify(
      null,
      Buffer.from(prefix + replyDigest.toString("hex")),
      hub.publicKey,
      signature,
    ),
  ).toBe(true);
  expect(
    verify(
      null,
      Buffer.from(prefix.replace("503", "429") + replyDigest.toString("hex")),
      hub.publicKey,
      signature,
    ),
  ).toBe(false);
  const changedDigest = createHash("sha256")
    .update(replyBody.subarray(0, -1))
    .digest("hex");
  expect(
    verify(null, Buffer.from(prefix + changedDigest), hub.publicKey, signature),
  ).toBe(false);
});

test("rejects a public key or another key type when constructing the signer", () => {
  expect(() => createHubReplySigner(hub.publicKey)).toThrow("Ed25519");
  const { privateKey } = generateKeyPairSync("x25519");
  expect(() => createHubReplySigner(privateKey)).toThrow("Ed25519");
});
