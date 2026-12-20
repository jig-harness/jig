import { afterAll, beforeAll, expect, test } from "bun:test";
import { CLOCK_MS } from "./hub-server-data.ts";
import { installHub } from "./hub-server-install.ts";
import {
  fetchEpoch,
  hostMessage,
  message,
  refusal,
  renewMessage,
  result,
} from "./hub-server-messages.ts";
import { sendRequest, verifyHubReply } from "./hub-server-wire.ts";

let installation: Awaited<ReturnType<typeof installHub>>;
beforeAll(async () => {
  installation = await installHub();
}, 35_000);
afterAll(() => installation?.close());

const renewPath = "/v1/lease/renew";

test("serves the verified recovery epoch and signs refusals during quarantine", async () => {
  const hub = await installation.start("quarantined");
  try {
    expect((await fetchEpoch(hub)).payload).toMatchObject({
      quarantineActive: true,
      quarantineEndsAtMs: CLOCK_MS + 360_000,
    });
    const claim = hostMessage(
      installation,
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

const quarantineEndsAtMs = CLOCK_MS + 360_000;
const atClock = (ms: number) => ({ created: Math.floor(ms / 1_000) });
const admissionRequests = [
  [
    "/v1/work/claim",
    message("claim", "work.claim", {
      idempotencyKey: "test-claim",
      offerId: "a".repeat(32),
      workId: "test-work",
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      grantRevision: 1,
    }),
  ],
  [
    "/v1/owner/acquire",
    message("acquire", "owner.lease.acquire", {
      idempotencyKey: "test-acquire",
      repo: "acme/app",
      grantRevision: 1,
    }),
  ],
  [
    "/v1/effect/reserve",
    message("reserve", "effect.reserve", {
      idempotencyKey: "test-reserve",
      workId: "test-work",
      attempt: 1,
      leaseId: "f".repeat(32),
      grantRevision: 1,
      expectedEvidenceRevision: 1,
      effectKind: "git.push",
      effectDigest: `sha256:${"1".repeat(64)}`,
      ownerLeaseId: "9".repeat(32),
      ownerGeneration: 1,
      target: {
        repo: "acme/app",
        branch: "jig/test",
        expectedHeadSha: "a".repeat(40),
        expectedNewHeadSha: "c".repeat(40),
        patchDigest: `sha256:${"2".repeat(64)}`,
        bindingAuthorityGeneration: 1,
      },
    }),
  ],
  [
    "/v1/effect/consume",
    message("consume", "effect.consume", {
      workId: "test-work",
      attempt: 1,
      leaseId: "f".repeat(32),
      grantRevision: 1,
      expectedEvidenceRevision: 1,
      reservationId: "a".repeat(32),
      invocationId: "b".repeat(32),
      journalTipSeq: 1,
      journalTipDigest: `sha256:${"1".repeat(64)}`,
      patchDigest: `sha256:${"2".repeat(64)}`,
      ownerLeaseId: "9".repeat(32),
      ownerGeneration: 1,
    }),
  ],
] as const;

test("refuses admissions until the deadline and reopens without a restart", async () => {
  const hub = await installation.start("quarantined");
  try {
    await hub.setClock(quarantineEndsAtMs - 1);
    expect((await fetchEpoch(hub)).payload).toMatchObject({
      quarantineActive: true,
      quarantineEndsAtMs,
    });
    for (const [path, document] of admissionRequests) {
      const request = hostMessage(
        installation,
        path,
        document,
        atClock(quarantineEndsAtMs - 1),
      );
      const reply = await sendRequest(hub.address("host"), request.message);
      verifyHubReply(reply, hub.hubKey, request.nonce);
      refusal(reply, 503, "quarantine-active");
      expect(result(reply).meta?.retryMs).toBe(1_000);
    }
    expect((await hub.statistics()).dispatches).toEqual([]);

    await hub.setClock(quarantineEndsAtMs);
    expect((await fetchEpoch(hub)).payload).toMatchObject({
      quarantineActive: false,
      quarantineEndsAtMs: null,
    });
    for (const [path, document] of admissionRequests) {
      const request = hostMessage(
        installation,
        path,
        document,
        atClock(quarantineEndsAtMs),
      );
      const reply = await sendRequest(hub.address("host"), request.message);
      // The handler ran. Without a recovered authority the Hub then refuses
      // to sign an admission, which is a different refusal from quarantine.
      expect((await hub.dispatch(document.id)).id).toBe(document.id);
      expect(result(reply).payload.code, path).not.toBe("quarantine-active");
      if (path === "/v1/owner/acquire") expect(reply.status).toBe(200);
    }
  } finally {
    await hub.stop();
  }
});

test("answers lease renewals itself during quarantine and dispatches them after", async () => {
  const hub = await installation.start("quarantined");
  try {
    const document = message("renew-quarantine", "lease.renew", {
      leases: [
        { leaseId: "e".repeat(32), workId: "test-work", attempt: 1 },
        { leaseId: "d".repeat(32), workId: "other-work", attempt: 2 },
      ],
      ownerLeases: [
        { ownerLeaseId: "c".repeat(32), repo: "acme/app", ownerGeneration: 1 },
      ],
    });
    const renew = hostMessage(installation, renewPath, document);
    const reply = await sendRequest(hub.address("host"), renew.message);
    verifyHubReply(reply, hub.hubKey, renew.nonce, "lease.renewed");
    expect(reply.status).toBe(200);
    expect(result(reply)).toMatchObject({
      kind: "lease.renewed",
      replyTo: "renew-quarantine",
      payload: {
        serverTimeMs: CLOCK_MS,
        results: [
          { leaseId: "e".repeat(32), status: "quarantine-active" },
          { leaseId: "d".repeat(32), status: "quarantine-active" },
        ],
        ownerResults: [
          { ownerLeaseId: "c".repeat(32), status: "quarantine-active" },
        ],
      },
    });
    const plain = hostMessage(
      installation,
      renewPath,
      renewMessage("renew-plain"),
    );
    const plainReply = await sendRequest(hub.address("host"), plain.message);
    verifyHubReply(plainReply, hub.hubKey, plain.nonce, "lease.renewed");
    expect(result(plainReply).payload).not.toHaveProperty("ownerResults");
    expect((await hub.statistics()).dispatches).toEqual([]);

    await hub.setClock(quarantineEndsAtMs);
    const after = hostMessage(
      installation,
      renewPath,
      renewMessage("renew-after"),
      atClock(quarantineEndsAtMs),
    );
    const reopened = await sendRequest(hub.address("host"), after.message);
    verifyHubReply(reopened, hub.hubKey, after.nonce, "lease.renewed");
    expect((await hub.dispatch("renew-after")).id).toBe("renew-after");
    expect(result(reopened).payload.results).toMatchObject([
      { status: "renewed" },
    ]);
  } finally {
    await hub.stop();
  }
});
