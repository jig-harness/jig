import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { type IncomingMessage, Server } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  HubHandler,
  HubHandlers,
  HubOptions,
  HubReply,
  HubRequest,
  HubRequestDeadline,
  HubStartupOutcome,
} from "../../packages/hub/src/server/types.ts";
import {
  BEARER,
  BUSY_RETRY_MS,
  CLOCK_MS,
  CSRF_TOKEN,
  type FixtureMessage,
  FRONT_SECRET,
  HubFixtureError,
  INCARNATION,
  INSTANCE_ID,
  JOIN_POLL_TOKEN,
  MANIFEST_DIGEST,
  ORIGIN,
  RATE_RETRY_MS,
  RECOVERY_EPOCH,
  SESSION,
  type SentMessage,
  type StartupScenario,
  type Statistics,
  webhookSignature,
} from "./hub-server-data.ts";

type StartHub = (options: HubOptions) => Promise<HubStartupOutcome>;
const localhost = { hostname: "127.0.0.1", port: 0 };
const heldRequests = new Set<() => void>();
const dispatches: Statistics["dispatches"][number][] = [];
const decodes: Record<string, number> = {};
const nonceRecords: Statistics["nonceRecords"][number][] = [];
const defects: Statistics["defects"][number][] = [];
let clockMs = CLOCK_MS;
const retainedNonces = new Set<string>();

function send(value: FixtureMessage): void {
  const sent: SentMessage = {
    sentAtMs: Temporal.Now.instant().epochMilliseconds,
    message: value,
  };
  process.send?.(sent);
}

function envelope(request: HubRequest) {
  return request.message as { id: string; payload: Record<string, unknown> };
}

function holdRequest(
  { signal, deadlineAtMs }: HubRequestDeadline,
  id?: string,
): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  function abort() {
    if (id !== undefined) {
      send({ type: "cancelled", id, deadlineAtMs });
    }
    resolve();
  }
  heldRequests.add(resolve);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  return promise.finally(() => {
    heldRequests.delete(resolve);
    signal.removeEventListener("abort", abort);
  });
}

function releaseRequests(): void {
  for (const resolve of heldRequests) resolve();
  heldRequests.clear();
}

function reply(request: HubRequest, kind: string, payload: object): HubReply {
  return {
    status: 200,
    message: {
      kind,
      v: 1,
      id: "reply",
      replyTo: envelope(request).id,
      payload,
    },
  };
}

function dispatch(handler: HubHandler): HubHandler {
  return (request) => {
    const id = envelope(request)?.id ?? request.path;
    dispatches.push({ listener: request.listener, id });
    send({ type: "dispatch", id });
    return handler(request);
  };
}

const writeRequest = dispatch((request) =>
  reply(request, "request.recorded", {
    requestId: "test-request",
    requestRevision: 1,
    state: "recorded",
    recordedAtMs: CLOCK_MS,
    grantRevision: 1,
    grantExpiresAtMs: CLOCK_MS + 60_000,
    serverTimeMs: CLOCK_MS,
  }),
);

const handlers: HubHandlers = {
  host: {
    "host.status": dispatch(async (request) => {
      const { id, payload } = envelope(request);
      if (id.startsWith("held-status-")) await holdRequest(request);
      if (id === "handler-defect")
        throw new HubFixtureError("private diagnostic detail");
      return reply(request, "host.status.recorded", {
        acceptedSampleSeq: payload.hostSampleSeq,
        serverTimeMs: CLOCK_MS,
      });
    }),
    "lease.renew": dispatch(async (request) => {
      const { id } = envelope(request);
      if (id === "held-renew-handler") {
        await holdRequest(request, id);
        throw new HubFixtureError("late fixture defect");
      }
      return reply(request, "lease.renewed", {
        serverTimeMs: CLOCK_MS,
        results: [
          {
            leaseId: "f".repeat(32),
            status: "renewed",
            leaseExpiresAtMs: CLOCK_MS + 60_000,
          },
        ],
      });
    }),
    "work.claim": dispatch((request) =>
      reply(request, "work.granted", {
        instanceId: INSTANCE_ID,
        hostId: "1".repeat(32),
        incarnation: INCARNATION,
        authorityGeneration: 1,
        workId: "test-work",
        attempt: 1,
        leaseId: "f".repeat(32),
        leaseExpiresAtMs: CLOCK_MS + 60_000,
        evidenceRevision: 1,
        evaluationGeneration: 1,
        grantRevision: 1,
        target: {
          targetKind: "pr-branch",
          prNumber: 7,
          branch: "jig/test",
          headSha: "a".repeat(40),
          baseSha: "b".repeat(40),
        },
        serverTimeMs: CLOCK_MS,
        replayed: false,
      }),
    ),
    "owner.lease.acquire": dispatch((request) =>
      reply(request, "owner.lease.granted", {
        repo: "acme/app",
        ownerLeaseId: "9".repeat(32),
        ownerGeneration: 1,
        leaseExpiresAtMs: CLOCK_MS + 60_000,
        drainMarginMs: 1_000,
        serverTimeMs: CLOCK_MS,
      }),
    ),
    "effect.reserve": dispatch((request) =>
      reply(request, "effect.reserved", {
        reservationId: "a".repeat(32),
        workId: "test-work",
        attempt: 1,
        effectKind: "git.push",
        effectDigest: `sha256:${"1".repeat(64)}`,
        expiresAtMs: CLOCK_MS + 60_000,
        serverTimeMs: CLOCK_MS,
      }),
    ),
    "effect.consume": dispatch((request) =>
      reply(request, "effect.admitted", {
        instanceId: INSTANCE_ID,
        reservationId: "a".repeat(32),
        invocationId: "b".repeat(32),
        effectKind: "git.push",
        effectDigest: `sha256:${"1".repeat(64)}`,
        hostId: "1".repeat(32),
        incarnation: INCARNATION,
        authorityGeneration: 1,
        grantRevision: 1,
        admittedAtMs: CLOCK_MS,
        receiptExpiresAtMs: CLOCK_MS + 60_000,
        evidenceDeadlineAtMs: CLOCK_MS + 30_000,
      }),
    ),
    "host.ack": dispatch((request) =>
      reply(request, "host.acked", {
        ackedStreamSeq: envelope(request).payload.streamSeq,
        serverTimeMs: CLOCK_MS,
      }),
    ),
    "effect.status": dispatch((request) =>
      reply(request, "effect.status", {
        reservationId: "a".repeat(32),
        workId: "test-work",
        attempt: 1,
        effectKind: "git.push",
        state: "reserved",
        exclusivityHeld: false,
        serverTimeMs: CLOCK_MS,
      }),
    ),
    "work.result": dispatch((request) =>
      reply(request, "work.result.recorded", {
        workId: "test-work",
        attempt: 1,
        resultKind: "terminal",
        attemptClosed: true,
        recordedAtMs: CLOCK_MS,
      }),
    ),
    "join.start": dispatch(async (request) => {
      const { id, payload } = envelope(request);
      if (id === "held-join-handler") await holdRequest(request, id);
      return reply(request, "join.started", {
        joinId: "a".repeat(32),
        pollToken: JOIN_POLL_TOKEN,
        userCode: "ABCDEFGH",
        verificationUri: ORIGIN,
        pollIntervalMs: 3_000,
        expiresAtMs: CLOCK_MS + 600_000,
        challenge: payload.challenge,
      });
    }),
    "join.status": dispatch(async (request) => {
      const { challenge, joinId } = envelope(request).payload;
      await holdRequest(request);
      return reply(request, "join.status", {
        challenge,
        joinId,
        status: "pending",
      });
    }),
  },
  webhooks: {
    github: dispatch(() => ({ status: 200, message: { accepted: true } })),
  },
  feed: { "work.hold": writeRequest },
  auth: {
    "auth.session.manage": dispatch(() => ({
      status: 200,
      message: { id: "test-viewer" },
    })),
    "work.hold": writeRequest,
  },
};

function options(
  scenario: StartupScenario,
  packageDigest: string,
  hostPublicKey: string,
  signingKey: HubOptions["signingKey"],
  currentSchema: number,
): HubOptions {
  const emptyHead = {
    seq: 0,
    digest: `sha256:${createHash("sha256").digest("hex")}`,
  };
  const browser = {
    instanceId: INSTANCE_ID,
    id: "test-viewer",
    capabilities: ["work.read", "work.operate"],
    csrfToken: CSRF_TOKEN,
  };
  const publicKey = createPublicKey({
    key: Buffer.from(hostPublicKey, "base64url"),
    format: "der",
    type: "spki",
  });
  return {
    instanceId: INSTANCE_ID,
    recoveryEpoch: RECOVERY_EPOCH,
    startup: {
      expectedManifestDigest:
        scenario === "manifest-digest" ? "bad-digest" : MANIFEST_DIGEST,
      expectedPackageDigest:
        scenario === "package-digest" ? "0".repeat(64) : packageDigest,
      packageDigest,
      schemaVersion:
        scenario === "schema-version" ? currentSchema - 1 : currentSchema,
      recovery: {
        local: emptyHead,
        anchor:
          scenario === "recovery-position"
            ? { seq: 1, digest: `sha256:${"f".repeat(64)}` }
            : emptyHead,
        recoveryEpoch:
          scenario === "recovery-epoch" ? RECOVERY_EPOCH + 1 : RECOVERY_EPOCH,
        // Evidence from an untyped caller may leave the deadline out.
        ...(scenario === "quarantine-missing"
          ? ({} as { quarantineEndsAtMs: null })
          : {
              quarantineEndsAtMs:
                scenario === "quarantined" ? CLOCK_MS + 360_000 : null,
            }),
      },
    },
    listeners: {
      host: localhost,
      feed: localhost,
      webhooks: localhost,
      auth: localhost,
    },
    authMode: scenario === "front" ? "front" : "both",
    dashboardOrigin: ORIGIN,
    signingKey,
    now: () => clockMs,
    onDefect({ traceId, cause }) {
      defects.push({
        ...(traceId === undefined ? {} : { traceId }),
        detail: String(cause),
      });
    },
    handlers,
    lanes: { normal: 2, renew: 1, challenge: 1, retryMs: BUSY_RETRY_MS },
    auth: {
      credential({ credentialId }) {
        if (
          ![
            "active-host",
            "held-rate-host",
            "rate-limited-host",
            "revoked-host",
          ].includes(credentialId)
        )
          return undefined;
        return {
          instanceId: INSTANCE_ID,
          publicKey,
          incarnation: INCARNATION,
          audience: "host",
          state: credentialId === "revoked-host" ? "revoked" : "active",
        };
      },
      recordNonce(record) {
        const key = JSON.stringify([
          record.instanceId,
          record.credentialId,
          record.recoveryEpoch,
          record.nonce,
        ]);
        if (retainedNonces.has(key)) return "reused";
        retainedNonces.add(key);
        nonceRecords.push(record);
        return "recorded";
      },
      front: ({ secret }) => (secret === FRONT_SECRET ? browser : undefined),
      bearer: ({ token }) =>
        token === BEARER
          ? { ...browser, capabilities: ["work.read"] }
          : undefined,
      session: ({ token }) => (token === SESSION ? browser : undefined),
      enrollment: ({ message }) =>
        (message as { payload: { pollToken?: string } }).payload.pollToken ===
        JOIN_POLL_TOKEN,
      webhook: ({ source, headers, body }) =>
        source === "github" &&
        headers.get("x-hub-signature-256") === webhookSignature(body),
      async rateLimit(request) {
        const { principal } = request;
        if (principal.kind !== "host") return undefined;
        if (principal.credentialId === "held-rate-host") {
          send({ type: "request", id: principal.credentialId });
          await holdRequest(request, principal.credentialId);
        }
        return principal.credentialId === "rate-limited-host"
          ? RATE_RETRY_MS
          : undefined;
      },
    },
  };
}

async function main(): Promise<void> {
  const entry = pathToFileURL(
    join(import.meta.dir, "installed", "main.js"),
  ).href;
  const { startHub, HUB_SCHEMA_VERSION } = (await import(entry)) as {
    startHub?: StartHub;
    HUB_SCHEMA_VERSION?: number;
  };
  if (typeof startHub !== "function" || typeof HUB_SCHEMA_VERSION !== "number")
    throw new HubFixtureError(
      "the installed Hub package does not export its server and schema version",
    );
  const packageDigest = process.env.JIG_TEST_PACKAGE_DIGEST;
  const hostPublicKey = process.env.JIG_TEST_HOST_PUBLIC_KEY;
  if (!packageDigest || !hostPublicKey)
    throw new HubFixtureError(
      "missing the installed package digest or test key",
    );

  const scenario = process.argv[2] as StartupScenario;
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const servers: Server[] = [];
  Server.prototype.listen = new Proxy(Server.prototype.listen, {
    apply(listen, server, args) {
      if (scenario === "listener-bind" && servers.length === 1) {
        const bound = servers[0]?.address();
        if (bound && typeof bound !== "string")
          args[0] = { ...args[0], port: bound.port };
      }
      servers.push(server);
      server.prependListener("request", (request: IncomingMessage) => {
        const id = request.headers["x-test-held-request"];
        if (typeof id === "string") send({ type: "request", id });
      });
      return Reflect.apply(listen, server, args);
    },
  });

  JSON.parse = new Proxy(JSON.parse, {
    apply(parse, receiver, args) {
      const input: unknown = args[0];
      if (typeof input === "string") {
        const id = /"id":\s*"(decode-[a-z-]+)"/.exec(input.slice(0, 128))?.[1];
        if (id !== undefined) decodes[id] = (decodes[id] ?? 0) + 1;
      }
      return Reflect.apply(parse, receiver, args);
    },
  });

  const started = await startHub(
    options(
      scenario,
      packageDigest,
      hostPublicKey,
      privateKey,
      HUB_SCHEMA_VERSION,
    ),
  );
  if (!started.ok) {
    console.log(
      JSON.stringify({
        code: started.failure.code,
        reason: started.failure.reason,
        bindAttempts: servers.length,
        openListeners: servers.filter((server) => server.listening).length,
      }),
    );
    process.exitCode = 1;
    return;
  }
  const hub = started.value;
  if (
    scenario !== "both" &&
    scenario !== "front" &&
    scenario !== "quarantined"
  ) {
    await hub.stop();
    throw new HubFixtureError(
      `the installed Hub started on unsafe ${scenario} evidence`,
    );
  }
  process.on("message", async (message) => {
    if (typeof message === "object" && message !== null && "clock" in message) {
      clockMs = Number(message.clock);
      send({ type: "clock-set", nowMs: clockMs });
      return;
    }
    switch (message) {
      case "statistics":
        send({
          type: "statistics",
          statistics: { dispatches, decodes, nonceRecords, defects },
        });
        break;
      case "release":
        releaseRequests();
        send({ type: "released" });
        break;
      case "stop": {
        releaseRequests();
        const stopped = await hub.stop();
        if (!stopped.ok) {
          console.error(stopped.failure);
          process.exitCode = 1;
        }
        process.disconnect?.();
        break;
      }
    }
  });
  send({
    type: "ready",
    listeners: Object.fromEntries(
      Object.entries(hub.listeners).map(([name, address]) => [
        name,
        address.href,
      ]),
    ),
    bindAttempts: servers.length,
    hubPublicKey: publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64url"),
  });
}

if (import.meta.main) await main();
