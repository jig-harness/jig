import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import type { HubListener } from "../../packages/hub/src/server/types.ts";
import {
  BEARER,
  BUSY_RETRY_MS,
  CLOCK_MS,
  CSRF_TOKEN,
  FRONT_SECRET,
  INSTANCE_ID,
  JOIN_POLL_TOKEN,
  MANIFEST_DIGEST,
  ORIGIN,
  RATE_RETRY_MS,
  RECOVERY_EPOCH,
  SESSION,
  webhookSignature,
} from "./hub-server-data.ts";
import { installHub } from "./hub-server-install.ts";
import {
  header,
  holdRequestBody,
  reverseProxy,
  sendRequest,
  signedRequest,
  verifyHubReply,
  type WireReply,
  type WireRequest,
} from "./hub-server-wire.ts";

type Installation = Awaited<ReturnType<typeof installHub>>;
type Hub = Awaited<ReturnType<Installation["start"]>>;
let installation: Installation;
beforeAll(async () => {
  installation = await installHub();
}, 35_000);
afterAll(() => installation?.close());

const statusPath = "/v1/status";
const renewPath = "/v1/lease/renew";
const feedPath = "/feed/requests/hold";
const webhookPath = "/webhooks/github";
const authPath = "/auth/me";
const frontHeader = ["X-Jig-Front-Secret", FRONT_SECRET] as const;
const sessionHeader = ["Cookie", `__Host-jig_session=${SESSION}`] as const;
const originHeader = ["Origin", ORIGIN] as const;
const csrfHeader = ["X-Jig-Csrf", CSRF_TOKEN] as const;

const message = (id: string, kind: string, payload: object) => ({
  id,
  kind,
  v: 1,
  payload,
});
const statusMessage = (id = "status") =>
  message(id, "host.status", {
    hostSampleSeq: 4,
    sampledAtMs: CLOCK_MS,
    availableSlots: 1,
    activeAttempts: 0,
    degraded: false,
  });
const renewMessage = (id: string) =>
  message(id, "lease.renew", {
    leases: [{ leaseId: "f".repeat(32), workId: "test-work", attempt: 1 }],
  });
const feedMessage = message("hold", "work.hold", {
  workId: "test-work",
  expectedEvidenceRevision: 1,
  idempotencyKey: "test-hold",
  reason: "Pause the test work.",
});

function result(reply: WireReply) {
  return JSON.parse(reply.bytes.toString("utf8")) as {
    kind: string;
    v: number;
    replyTo?: string;
    meta?: { retryMs?: number; traceId?: string };
    payload: { code?: string; [name: string]: unknown };
  };
}

function refusal(reply: WireReply, status: number, code: string): void {
  expect(reply.status, `HTTP status for ${code}`).toBe(status);
  expect(result(reply)).toMatchObject({
    kind: "error",
    v: 1,
    payload: { code },
  });
}

function hostMessage(
  path: string,
  document: unknown,
  context?: Parameters<typeof signedRequest>[3],
) {
  return signedRequest(
    installation.hostKey,
    path,
    JSON.stringify(document),
    context,
  );
}

function feedRequest(
  headers: WireRequest["headers"],
  document: unknown = feedMessage,
): WireRequest {
  return {
    path: feedPath,
    body: JSON.stringify(document),
    ...(headers ? { headers } : {}),
  };
}

function githubRequest(body: string): WireRequest {
  return {
    path: webhookPath,
    headers: [["X-Hub-Signature-256", webhookSignature(Buffer.from(body))]],
    body,
  };
}

async function fetchEpoch(hub: Hub): Promise<ReturnType<typeof result>> {
  const challenge = Buffer.from("test-epoch-challenge").toString("base64url");
  const reply = await sendRequest(hub.address("host"), {
    path: "/v1/epoch",
    body: JSON.stringify(message("epoch", "epoch.fetch", { challenge })),
  });
  verifyHubReply(reply, hub.hubKey, challenge, "epoch.current");
  expect(reply.status).toBe(200);
  const epoch = result(reply);
  expect(epoch.payload).toMatchObject({
    instanceId: INSTANCE_ID,
    recoveryEpoch: RECOVERY_EPOCH,
    challenge,
  });
  return epoch;
}

describe("installed Hub listeners", () => {
  let hub: Hub;
  beforeAll(async () => {
    hub = await installation.start("both");
  });
  afterAll(async () => await hub?.stop());

  async function signedRefusal(
    request: WireRequest,
    status: number,
    code: string,
    nonce?: string,
    address = hub.address("host"),
  ): Promise<WireReply> {
    const reply = await sendRequest(address, request);
    verifyHubReply(reply, hub.hubKey, nonce);
    refusal(reply, status, code);
    return reply;
  }

  async function checkRenewal(id: string): Promise<void> {
    const signed = hostMessage(renewPath, renewMessage(id));
    const reply = await sendRequest(hub.address("host"), {
      ...signed.message,
      deadlineMs: 2_000,
    });
    expect(reply.status).toBe(200);
    verifyHubReply(reply, hub.hubKey, signed.nonce, "lease.renewed");
  }

  async function withHeldBodies(
    count: number,
    request: WireRequest,
    check: (replies: readonly Promise<WireReply>[]) => Promise<void>,
  ): Promise<void> {
    const holds: ReturnType<typeof holdRequestBody>[] = [];
    try {
      for (let index = 0; index < count; index += 1) {
        const id = `held-body-${index}`;
        const held = holdRequestBody(hub.address("host"), {
          ...request,
          headers: [...(request.headers ?? []), ["X-Test-Held-Request", id]],
        });
        held.reply.catch(() => undefined);
        holds.push(held);
        await hub.incoming(id);
      }
      await check(holds.map(({ reply }) => reply));
    } finally {
      for (const held of holds) held.close();
      await Promise.allSettled(holds.map(({ reply }) => reply));
    }
  }

  test("isolates all audience routes on direct sockets and through an HTTP reverse proxy", async () => {
    expect(hub.bindAttempts).toBe(4);
    expect(new Set(Object.values(hub.addresses)).size).toBe(4);
    const status = hostMessage(statusPath, statusMessage());
    const auth: WireRequest = {
      method: "GET",
      path: authPath,
      headers: [sessionHeader],
    };
    const github = githubRequest('{ "id": "webhook", "event": "opened" }');
    const front = feedRequest([frontHeader, originHeader, csrfHeader]);
    const valid = await Promise.all([
      sendRequest(hub.address("host"), status.message),
      sendRequest(hub.address("webhooks"), github),
      sendRequest(hub.address("feed"), front),
      sendRequest(hub.address("auth"), auth),
    ]);
    const [hostReply, ...otherReplies] = valid;
    expect(hostReply.status).toBe(200);
    verifyHubReply(hostReply, hub.hubKey, status.nonce, "host.status.recorded");
    for (const reply of otherReplies) expect(reply.status).toBe(200);

    const foreign: Record<HubListener, readonly WireRequest[]> = {
      host: [github, front, auth, { path: "/mcp" }],
      webhooks: [status.message, front, auth, { path: "/mcp" }],
      feed: [github, status.message, auth],
      auth: [github, status.message, { path: "/mcp" }],
    };
    const before = await hub.statistics();
    for (const [listener, requests] of Object.entries(foreign)) {
      const socket = hub.address(listener as HubListener);
      const proxy = await reverseProxy(socket);
      try {
        for (const address of [socket, proxy.url]) {
          for (const request of requests) {
            const reply = await sendRequest(address, request);
            if (listener === "host") verifyHubReply(reply, hub.hubKey);
            refusal(reply, 404, "not-found");
          }
        }
      } finally {
        await proxy.close();
      }
    }
    expect((await hub.statistics()).dispatches).toEqual(before.dispatches);
  });

  test("rejects duplicate security headers before digest checking or dispatch", async () => {
    const before = await hub.statistics();
    const duplicateNames = [
      "Host",
      "Content-Digest",
      "Signature-Input",
      "Signature",
      "X-Jig-Instance-Id",
      "X-Jig-Credential-Id",
      "X-Jig-Incarnation",
      "X-Jig-Authority-Generation",
      "X-Jig-Recovery-Epoch",
    ];
    const signed = hostMessage(statusPath, statusMessage("decode-duplicate"));
    const headers = signed.message.headers ?? [];
    for (const name of duplicateNames) {
      const original = headers.find(
        ([field]) => field.toLowerCase() === name.toLowerCase(),
      );
      if (!original) throw new Error(`the signer fixture omitted ${name}`);
      await signedRefusal(
        {
          ...signed.message,
          body: "{",
          headers: [...headers, [name, original[1]]],
        },
        400,
        "invalid-request",
      );
    }
    await signedRefusal(
      {
        ...signed.message,
        headers: [...headers, ["X-Jig-Probe", "same"], ["x-jig-probe", "same"]],
      },
      400,
      "invalid-request",
    );
    const proxy = await reverseProxy(hub.address("host"));
    try {
      await signedRefusal(
        {
          ...signed.message,
          headers: [...headers, ["host", "hub.example.test"]],
        },
        400,
        "invalid-request",
        undefined,
        proxy.url,
      );
    } finally {
      await proxy.close();
    }
    const after = await hub.statistics();
    expect(after.decodes["decode-duplicate"]).toBeUndefined();
    expect(after.dispatches).toEqual(before.dispatches);
  });

  test("rejects rewritten paths and queries and accepts an unchanged signed target", async () => {
    const socket = hub.address("host");
    const before = await hub.statistics();
    const validPath = `${statusPath}?cursor=a%2Fb&cursor=c`;
    const preserved = await reverseProxy(socket);
    try {
      const signed = hostMessage(validPath, statusMessage("proxy-status"));
      const reply = await sendRequest(preserved.url, signed.message);
      verifyHubReply(reply, hub.hubKey, signed.nonce, "host.status.recorded");
      expect(reply.status).toBe(200);
    } finally {
      await preserved.close();
    }

    for (const [covered, rewritten] of [
      ["/v1/hello", statusPath],
      [validPath, `${statusPath}?cursor=a%2fb&cursor=c`],
    ] as const) {
      const proxy = await reverseProxy(socket, () => rewritten);
      try {
        const signed = hostMessage(covered, statusMessage("decode-rewritten"));
        await signedRefusal(
          signed.message,
          401,
          "signature-invalid",
          signed.nonce,
          proxy.url,
        );
      } finally {
        await proxy.close();
      }
    }
    const signed = hostMessage(statusPath, statusMessage("decode-rewritten"));
    await signedRefusal(
      { ...signed.message, path: "/v1/probe/../status" },
      400,
      "invalid-request",
    );
    const after = await hub.statistics();
    expect(after.decodes["decode-rewritten"]).toBeUndefined();
    expect(after.dispatches.slice(before.dispatches.length)).toEqual([
      { listener: "host", id: "proxy-status" },
    ]);
  });

  test("checks instance, epoch, timing, digest, credential and signature before parsing JSON", async () => {
    const before = await hub.statistics();
    const malformed = '{"id":"decode-host-proof",';
    const wrongKey = generateKeyPairSync("ed25519").privateKey;
    const requests = [
      {
        context: { instanceId: "other-hub" },
        status: 403,
        code: "instance-mismatch",
      },
      {
        context: { recoveryEpoch: RECOVERY_EPOCH - 1 },
        status: 409,
        code: "stale-recovery-epoch",
      },
      {
        context: { created: CLOCK_MS / 1_000 - 120 },
        status: 401,
        code: "signature-expired",
      },
      {
        context: { credentialId: "unknown-host" },
        status: 401,
        code: "signature-invalid",
      },
      {
        context: { credentialId: "revoked-host" },
        status: 401,
        code: "credential-revoked",
      },
      {
        context: { incarnation: "previous-boot" },
        status: 409,
        code: "incarnation-fenced",
      },
      { key: wrongKey, status: 401, code: "signature-invalid" },
      { changeDigest: true, status: 400, code: "digest-mismatch" },
    ] as const;
    for (const spec of requests) {
      const signed = signedRequest(
        "key" in spec ? spec.key : installation.hostKey,
        statusPath,
        malformed,
        "context" in spec ? spec.context : {},
      );
      await signedRefusal(
        "changeDigest" in spec
          ? { ...signed.message, body: `${malformed} ` }
          : signed.message,
        spec.status,
        spec.code,
        signed.nonce,
      );
    }
    const after = await hub.statistics();
    expect(after.decodes["decode-host-proof"]).toBeUndefined();
    expect(after.nonceRecords).toEqual(before.nonceRecords);
    expect(after.dispatches).toEqual(before.dispatches);
  });

  test("decodes JSON once and refuses unknown fields, snake_case, coercion and unsupported versions", async () => {
    const before = await hub.statistics();
    const valid = statusMessage("decode-valid");
    const variants = [
      [{ ...valid, id: "decode-unknown", extra: true }, 400, "invalid-request"],
      [
        {
          ...valid,
          id: "decode-nested",
          payload: { ...valid.payload, extra: true },
        },
        400,
        "invalid-request",
      ],
      [
        {
          ...valid,
          id: "decode-snake",
          payload: { ...valid.payload, host_sample_seq: 4 },
        },
        400,
        "invalid-request",
      ],
      [
        {
          ...valid,
          id: "decode-string",
          payload: { ...valid.payload, availableSlots: "1" },
        },
        400,
        "invalid-request",
      ],
      [{ ...valid, id: "decode-version", v: 2 }, 426, "version-incompatible"],
    ] as const;
    for (const [document, status, code] of variants) {
      const signed = hostMessage(statusPath, document);
      await signedRefusal(signed.message, status, code, signed.nonce);
    }
    const malformed = signedRequest(
      installation.hostKey,
      statusPath,
      '{"id":"decode-malformed",',
    );
    await signedRefusal(
      malformed.message,
      400,
      "invalid-request",
      malformed.nonce,
    );
    const invalidBytes = Buffer.from(
      JSON.stringify(
        message("decode-utf", "host.status", {
          ...valid.payload,
          accountWalls: [
            { provider: "fixture-provider", state: "ok", resetsAtMs: null },
          ],
        }),
      ),
    );
    invalidBytes[invalidBytes.indexOf("fixture-provider")] = 0xff;
    const signedUtf8 = signedRequest(
      installation.hostKey,
      statusPath,
      invalidBytes,
    );
    await signedRefusal(
      signedUtf8.message,
      400,
      "invalid-request",
      signedUtf8.nonce,
    );

    for (const [packageDigest, protocolVersions] of [
      [`sha256:${"f".repeat(64)}`, [1]],
      [`sha256:${installation.digest}`, [2]],
    ] as const) {
      const incompatible = hostMessage(
        "/v1/hello",
        message("incompatible-peer", "host.hello", {
          hostMode: "dispatcher",
          packageDigest,
          protocolVersions,
          capabilities: [],
          ownerEligible: false,
        }),
      );
      const refused = await signedRefusal(
        incompatible.message,
        426,
        "version-incompatible",
        incompatible.nonce,
      );
      expect(result(refused).payload.reason).toContain("Reinstall");
      expect(result(refused).payload.reason).toContain(MANIFEST_DIGEST);
    }
    const signed = hostMessage(statusPath, valid);
    const response = await sendRequest(hub.address("host"), signed.message);
    verifyHubReply(response, hub.hubKey, signed.nonce, "host.status.recorded");
    expect(response.status).toBe(200);
    expect(result(response).replyTo).toBe(valid.id);

    await signedRefusal(signed.message, 401, "nonce-reused", signed.nonce);
    const after = await hub.statistics();
    for (const id of [
      ...variants.map(([document]) => document.id),
      "decode-malformed",
      valid.id,
    ])
      expect(after.decodes[id], id).toBe(1);
    expect(after.decodes["decode-utf"]).toBeUndefined();
    expect(after.dispatches.slice(before.dispatches.length)).toEqual([
      { listener: "host", id: valid.id },
    ]);
    expect(after.nonceRecords).toContainEqual({
      instanceId: INSTANCE_ID,
      credentialId: "active-host",
      recoveryEpoch: RECOVERY_EPOCH,
      nonce: signed.nonce,
      retainUntilAtMs: signed.retainUntilAtMs,
    });
  });

  test("binds browser credentials to their own audience and checks Origin and CSRF on writes", async () => {
    const before = await hub.statistics();
    const badOrigin = ["Origin", "https://other.example.test"] as const;
    const badCsrf = ["X-Jig-Csrf", "other-csrf-token"] as const;
    for (const [listener, credential] of [
      ["feed", frontHeader],
      ["auth", sessionHeader],
    ] as const) {
      const url = hub.address(listener);
      for (const headers of [
        [credential, csrfHeader],
        [credential, badOrigin, csrfHeader],
        [credential, originHeader],
        [credential, originHeader, badCsrf],
      ])
        refusal(
          await sendRequest(url, feedRequest(headers)),
          403,
          "csrf-failed",
        );
      const differentInstance = ["X-Jig-Instance-Id", "other-hub"] as const;
      refusal(
        await sendRequest(
          url,
          feedRequest([
            credential,
            originHeader,
            csrfHeader,
            differentInstance,
          ]),
        ),
        403,
        "instance-mismatch",
      );
      const valid = await sendRequest(
        url,
        feedRequest([credential, originHeader, csrfHeader]),
      );
      expect(valid.status).toBe(200);
      expect(header(valid, "Cache-Control")).toBe("no-store");
      expect(result(valid).kind).toBe("request.recorded");
      const invalid = {
        ...feedMessage,
        payload: { ...feedMessage.payload, expectedEvidenceRevision: "1" },
      };
      refusal(
        await sendRequest(
          url,
          feedRequest([credential, originHeader, csrfHeader], invalid),
        ),
        400,
        "invalid-request",
      );
    }
    for (const [listener, wrongCredential] of [
      ["feed", sessionHeader],
      ["auth", frontHeader],
      ["auth", ["Authorization", `Bearer ${BEARER}`]],
    ] as const)
      refusal(
        await sendRequest(
          hub.address(listener),
          feedRequest([wrongCredential, originHeader, csrfHeader]),
        ),
        401,
        "unauthorized",
      );
    const noWriteGrant = await sendRequest(
      hub.address("feed"),
      feedRequest([["Authorization", `Bearer ${BEARER}`]]),
    );
    refusal(noWriteGrant, 403, "outside-scope");
    const after = await hub.statistics();
    expect(after.dispatches.slice(before.dispatches.length)).toEqual([
      { listener: "feed", id: "hold" },
      { listener: "auth", id: "hold" },
    ]);
  });

  test("authenticates native webhook bytes before decoding", async () => {
    const before = await hub.statistics();
    const raw = '{"id":"decode-webhook",';
    const signed = githubRequest(raw);
    refusal(
      await sendRequest(hub.address("webhooks"), {
        ...signed,
        body: `${raw} `,
      }),
      401,
      "unauthorized",
    );
    expect((await hub.statistics()).decodes["decode-webhook"]).toBeUndefined();
    refusal(
      await sendRequest(hub.address("webhooks"), signed),
      400,
      "invalid-request",
    );
    const after = await hub.statistics();
    expect(after.decodes["decode-webhook"]).toBe(1);
    expect(after.dispatches).toEqual(before.dispatches);
  });

  test("enforces streaming body caps on host and feed and the separate webhook cap", async () => {
    const before = await hub.statistics();
    const oversized = " ".repeat(1024 * 1024 + 1);
    const chunked = ["Transfer-Encoding", "chunked"] as const;
    const signed = signedRequest(installation.hostKey, statusPath, oversized);
    await signedRefusal(
      {
        ...signed.message,
        headers: [...(signed.message.headers ?? []), chunked],
      },
      413,
      "payload-too-large",
      signed.nonce,
    );
    const feed = await sendRequest(hub.address("feed"), {
      path: feedPath,
      body: oversized,
      headers: [frontHeader, originHeader, csrfHeader, chunked],
    });
    refusal(feed, 413, "payload-too-large");
    const source = hub.address("webhooks");
    const largeWebhook = githubRequest(
      `{"id":"large-webhook","text":"${oversized}"}`,
    );
    expect((await sendRequest(source, largeWebhook)).status).toBe(200);
    refusal(
      await sendRequest(source, {
        path: webhookPath,
        headers: [["Content-Length", String(25 * 1024 * 1024 + 1)]],
      }),
      413,
      "payload-too-large",
    );
    expect(
      (await hub.statistics()).dispatches.slice(before.dispatches.length),
    ).toEqual([{ listener: "webhooks", id: "large-webhook" }]);
  });

  test("signs challenge replies, wrong methods, rate limits and handler defects", async () => {
    expect((await fetchEpoch(hub)).payload.quarantineActive).toBe(false);
    const head = await sendRequest(hub.address("host"), {
      path: statusPath,
      method: "HEAD",
    });
    verifyHubReply(head, hub.hubKey);
    expect(head.status).toBe(405);
    expect(head.bytes).toHaveLength(0);

    const before = await hub.statistics();
    const expected = hostMessage(statusPath, statusMessage("decode-expect"));
    await signedRefusal(
      {
        ...expected.message,
        headers: [
          ...(expected.message.headers ?? []),
          ["Expect", "100-continue"],
        ],
      },
      400,
      "invalid-request",
      expected.nonce,
    );
    const throttled = hostMessage(statusPath, statusMessage("rate-limit"), {
      credentialId: "rate-limited-host",
    });
    const limited = await signedRefusal(
      throttled.message,
      429,
      "rate-limited",
      throttled.nonce,
    );
    expect(result(limited).meta?.retryMs).toBe(RATE_RETRY_MS);
    const defect = hostMessage(statusPath, statusMessage("handler-defect"));
    const failed = await signedRefusal(
      defect.message,
      500,
      "internal-defect",
      defect.nonce,
    );
    expect(failed.bytes.toString("utf8")).not.toContain(
      "private diagnostic detail",
    );
    const after = await hub.statistics();
    expect(after.decodes["decode-expect"]).toBeUndefined();
    expect(after.defects.slice(before.defects.length)).toEqual([
      {
        traceId: String(result(failed).payload.traceId),
        detail: expect.stringContaining("private diagnostic detail"),
      },
    ]);
    expect(after.dispatches.slice(before.dispatches.length)).toEqual([
      { listener: "host", id: "handler-defect" },
    ]);
  });

  test("admits a signed renewal with all renewal body slots held", async () => {
    const id = "decode-held-renew";
    const stalled = hostMessage(renewPath, renewMessage(id), {
      credentialId: "unknown-host",
    });
    await withHeldBodies(8, stalled.message, async (replies) => {
      await checkRenewal("verified-renew");
      const first = await Promise.race(
        replies.map(async (response, index) => ({
          index,
          reply: await response,
        })),
      );
      expect(first.index).toBe(0);
      verifyHubReply(first.reply, hub.hubKey, stalled.nonce);
      expect(first.reply.status).toBeGreaterThanOrEqual(400);
    });
    const after = await hub.statistics();
    expect(after.decodes[id]).toBeUndefined();
    expect(after.dispatches.some((request) => request.id === id)).toBe(false);
    expect(
      after.nonceRecords.some(({ nonce }) => nonce === stalled.nonce),
    ).toBe(false);
  });

  test("signs challenge overloads after one decode even with all body slots held", async () => {
    const socket = hub.address("host");
    const heldId = "decode-held-join";
    const joinId = "a".repeat(32);
    const challenge = Buffer.from("held-join-challenge").toString("base64url");
    const holding = sendRequest(socket, {
      path: "/v1/join-status",
      body: JSON.stringify(
        message(heldId, "join.status", {
          joinId,
          challenge,
          pollToken: JOIN_POLL_TOKEN,
        }),
      ),
    });
    holding.catch(() => undefined);
    const shedId = "decode-shed-epoch";
    try {
      await hub.dispatch(heldId);
      const epochChallenge = Buffer.from("overload-epoch-challenge").toString(
        "base64url",
      );
      const request = {
        path: "/v1/epoch",
        body: JSON.stringify(
          message(shedId, "epoch.fetch", { challenge: epochChallenge }),
        ),
      };
      await withHeldBodies(4, request, async () => {
        const busy = await signedRefusal(
          request,
          503,
          "hub-busy",
          epochChallenge,
        );
        expect(result(busy)).toMatchObject({
          replyTo: shedId,
          meta: { retryMs: BUSY_RETRY_MS },
        });
      });
    } finally {
      await hub.release();
      await holding;
    }
    const released = await holding;
    expect(released.status).toBe(200);
    verifyHubReply(released, hub.hubKey, challenge, "join.status");
    const after = await hub.statistics();
    expect(after.decodes[heldId]).toBe(1);
    expect(after.decodes[shedId]).toBe(1);
  });

  test("signs a handler timeout and releases the renewal lane", async () => {
    const id = "held-renew-handler";
    const signed = hostMessage(renewPath, renewMessage(id));
    try {
      const expired = await signedRefusal(
        { ...signed.message, deadlineMs: 2_750 },
        504,
        "deadline-passed",
        signed.nonce,
      );
      expect((await hub.cancelled(id)).deadlineAtMs).toBe(CLOCK_MS + 2_000);
      expect((await hub.statistics()).defects.at(-1)).toEqual({
        traceId: String(result(expired).meta?.traceId),
        detail: expect.stringContaining("late fixture defect"),
      });
      await checkRenewal("renew-after-deadline");
    } finally {
      await hub.release();
    }
  });

  test("cancels rate limiting on disconnect and releases the renewal lane", async () => {
    const credentialId = "held-rate-host";
    const signed = hostMessage(renewPath, renewMessage("held-rate"), {
      credentialId,
    });
    const client = new AbortController();
    const request = sendRequest(hub.address("host"), {
      ...signed.message,
      signal: client.signal,
    });
    const closed = request.catch(() => undefined);
    try {
      await hub.incoming(credentialId);
      client.abort();
      expect((await hub.cancelled(credentialId)).deadlineAtMs).toBe(
        CLOCK_MS + 2_000,
      );
      await checkRenewal("renew-after-disconnect");
    } finally {
      client.abort();
      await hub.release();
      await closed;
    }
  }, 20_000);

  test("sheds signed normal traffic while renewals and the other dedicated lanes complete", async () => {
    const socket = hub.address("host");
    const before = await hub.statistics();
    const heldIds = ["held-status-one", "held-status-two"] as const;
    const inflight = heldIds.map((id) => {
      const signed = hostMessage(statusPath, statusMessage(id));
      return sendRequest(socket, signed.message);
    });
    const waiting = Promise.all(inflight);
    // Keep ownership of pending sockets if an assertion fails before release.
    waiting.catch(() => undefined);
    try {
      for (const id of heldIds) await hub.dispatch(id);
      const lowPriority = hostMessage(statusPath, statusMessage("shed-status"));
      const busy = await signedRefusal(
        lowPriority.message,
        503,
        "hub-busy",
        lowPriority.nonce,
      );
      expect(result(busy).meta?.retryMs).toBe(BUSY_RETRY_MS);
      const urgent = [
        [renewPath, renewMessage("renew"), "lease.renewed"],
        [
          "/v1/ack",
          message("ack", "host.ack", { streamSeq: 1, cursor: "test-cursor" }),
          "host.acked",
        ],
        [
          "/v1/effect/status",
          message("effect", "effect.status", { idempotencyKey: "test-effect" }),
          "effect.status",
        ],
        [
          "/v1/work/result",
          message("result", "work.result", {
            idempotencyKey: "test-result",
            workId: "test-work",
            attempt: 1,
            leaseId: "f".repeat(32),
            resultKind: "terminal",
            outcome: "completed",
            evidenceRevision: 1,
            summary: "Completed the test work.",
            completedAtMs: CLOCK_MS,
          }),
          "work.result.recorded",
        ],
      ] as const;
      await Promise.all(
        urgent.map(async ([path, document, replyKind]) => {
          const signed = hostMessage(path, document);
          const reply = await sendRequest(socket, {
            ...signed.message,
            deadlineMs: 2_000,
          });
          verifyHubReply(reply, hub.hubKey, signed.nonce, replyKind);
          expect(reply.status).toBe(200);
        }),
      );
    } finally {
      await hub.release();
      await waiting;
    }
    for (const reply of await waiting) expect(reply.status).toBe(200);
    const dispatched = (await hub.statistics()).dispatches.slice(
      before.dispatches.length,
    );
    expect(dispatched.map(({ id }) => id).sort()).toEqual(
      [...heldIds, "renew", "ack", "effect", "result"].sort(),
    );
  });
});

test("keeps the auth listener closed in front-only mode", async () => {
  const hub = await installation.start("front");
  try {
    expect(Object.keys(hub.addresses).sort()).toEqual([
      "feed",
      "host",
      "webhooks",
    ]);
    expect(hub.bindAttempts).toBe(3);
    refusal(
      await sendRequest(hub.address("feed"), { method: "GET", path: authPath }),
      404,
      "not-found",
    );
  } finally {
    await hub.stop();
  }
});

test("serves the verified recovery epoch and signs refusals during quarantine", async () => {
  const hub = await installation.start("quarantined");
  try {
    expect((await fetchEpoch(hub)).payload).toMatchObject({
      quarantineActive: true,
      quarantineEndsAtMs: CLOCK_MS + 360_000,
    });
    const claim = hostMessage(
      "/v1/work/claim",
      message("claim", "work.claim", {
        idempotencyKey: "test-claim",
        offerId: "a".repeat(32),
        workId: "test-work",
        expectedEvidenceRevision: 1,
        evaluationGeneration: 1,
        grantRevision: 1,
      }),
    );
    const reply = await sendRequest(hub.address("host"), claim.message);
    verifyHubReply(reply, hub.hubKey, claim.nonce);
    refusal(reply, 503, "quarantine-active");
    expect(result(reply).meta?.retryMs).toBe(300_000);
    expect((await hub.statistics()).dispatches).toEqual([]);
  } finally {
    await hub.stop();
  }
});

test.each([
  ["package-digest", "package-incompatible", 0],
  ["manifest-digest", "package-incompatible", 0],
  ["schema-version", "schema-incompatible", 0],
  ["recovery-position", "recovery-unsafe", 0],
  ["recovery-epoch", "recovery-unsafe", 0],
  ["listener-bind", "listener-bind-failed", 2],
] as const)(
  "returns a structured %s startup failure and leaves no open listener",
  (scenario, code, bindAttempts) => {
    const run = installation.unsafeStartup(scenario);
    expectSpawnExit(run, 1, `installed Hub on ${scenario} evidence`);
    const stdout = run.stdout.toString().trim();
    expect(stdout, run.stderr.toString()).not.toBe("");
    expect(JSON.parse(stdout)).toEqual({
      code,
      reason: expect.any(String),
      bindAttempts,
      openListeners: 0,
    });
  },
);
