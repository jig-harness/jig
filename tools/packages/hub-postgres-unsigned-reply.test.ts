// What a host reads when the Hub made a decision and cannot sign the reply to
// it: whether the Hub is paused, and whether the request may be repeated.
import type {
  EffectConsumeRequest,
  JoinStartRequest,
  JoinStatusRequest,
} from "@jig/protocol/contract";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { freshKeys } from "../../packages/dispatcher/src/enrollment/join.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../packages/hub/src/recovery-log/postgres.ts";
import { HUB_SCHEMA_VERSION, startHub } from "../../packages/hub/src/server.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import type {
  HubHandlers,
  HubRequest,
} from "../../packages/hub/src/server/types.ts";
import type * as storage from "../../packages/hub/src/storage/index.ts";
import { keyFingerprint } from "../../packages/protocol/src/host-proof.ts";
import { grant } from "../design/hub-storage-fixture.ts";
import {
  initial,
  open,
  recoveryFixture,
  reservationId,
  reserveLaunch,
  runner,
} from "../design/hub-storage-recovery-fixture.ts";
import { JOIN_POLL_TOKEN, MANIFEST_DIGEST, ORIGIN } from "./hub-server-data.ts";
import { sendRequest, signedRequest } from "./hub-server-wire.ts";
import { cutProxy } from "./postgres-cut-proxy.ts";
import { openLite, prepared } from "./postgres-prepared-hub.ts";
import { openHub } from "./postgres-recovery-hub.ts";
import { recoveryDatabase } from "./recovery-log/postgres-fixture.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

const positionOf = (hub: Pick<storage.RecoveredHubStorage, "partitionHead">) =>
  hub.partitionHead("directory")?.sequence;

const hostKey = generateKeyPairSync("ed25519");

async function serve(
  authority: storage.RecoveredHubStorage,
  host: NonNullable<HubHandlers["host"]>,
) {
  const loopback = { hostname: "127.0.0.1", port: 0 };
  const packageDigest = "b".repeat(64);
  const result = await startHub({
    instanceId: initial.instanceId,
    recoveryEpoch: initial.recoveryEpoch,
    authority,
    signingKey: generateKeyPairSync("ed25519").privateKey,
    listeners: { host: loopback, webhooks: loopback, feed: loopback },
    relay: new Map(),
    startup: {
      packageDigest,
      expectedPackageDigest: packageDigest,
      expectedManifestDigest: MANIFEST_DIGEST,
      schemaVersion: HUB_SCHEMA_VERSION,
      recovery: {
        local: EMPTY_RECOVERY_CHECKPOINT,
        anchor: EMPTY_RECOVERY_CHECKPOINT,
        recoveryEpoch: initial.recoveryEpoch,
        quarantineEndsAtMs: null,
      },
    },
    auth: {
      enrollment: () => true,
      credential: () => ({
        instanceId: initial.instanceId,
        publicKey: hostKey.publicKey,
        incarnation: runner.boot,
        audience: "host",
        state: "active",
      }),
      recordNonce: () => "recorded",
    },
    handlers: { host },
  });
  if (!result.ok) throw new Error(result.failure.reason);
  return result.value;
}

/** Use a host route with one database decision before the reply is signed. */
const serveDecision = (authority: storage.RecoveredHubStorage) =>
  serve(authority, {
    async "join.status"({ message }) {
      const { id, payload } = message as JoinStatusRequest;
      const decision = await authority.recordDirectoryGrant(grant);
      if (!decision.ok) throw new RequestRefusal("recovery-paused");
      return {
        status: 200,
        message: {
          kind: "join.status",
          v: 1,
          id: "joined",
          replyTo: id,
          payload: {
            joinId: payload.joinId,
            challenge: payload.challenge,
            status: "pending",
            retryMs: 3_000,
          },
        },
      };
    },
  });

function isSigned({ headers }: Awaited<ReturnType<typeof sendRequest>>) {
  return headers.some(
    (value, i) => i % 2 === 0 && value.toLowerCase() === "x-jig-signature",
  );
}

const joinStatusRequest = {
  path: "/v1/join-status",
  body: JSON.stringify({
    kind: "join.status",
    v: 1,
    id: "join",
    payload: {
      joinId: "a".repeat(32),
      pollToken: JOIN_POLL_TOKEN,
      challenge: "c".repeat(43),
    },
  }),
};

for (const engine of ["SQLite", "PostgreSQL"] as const)
  test.skipIf(!address)(
    `a Hub on ${engine} reports recovery-paused when its recovery log is unavailable`,
    async () => {
      await using f = await prepared();
      const partitions = f.db.query("SELECT p FROM partition_head").all() as {
        p: string;
      }[];
      await using anchor = await recoveryDatabase(
        initial.instanceId,
        partitions.map(({ p }) => p),
      );
      await using proxy = await cutProxy(anchor.login("writer"));
      const log = anchor.use(
        openPostgresRecoveryLog(proxy.url, { timeoutMs: 2_000 }),
      );
      const coordinator = anchor.use(
        openPostgresRecoveryCoordinator(anchor.login("operator")),
      );
      const options = { log, coordinator, onFailure: () => undefined };
      using authority =
        engine === "SQLite"
          ? await openLite(f, options)
          : await openHub(f.url, f.anchor, options);
      const server = await serveDecision(authority);
      try {
        const send = () =>
          sendRequest(server.listeners.host, joinStatusRequest);
        const first = await send();
        expect(first.status).toBe(200);
        expect(isSigned(first)).toBe(true);

        await proxy.close();
        const reply = await send();
        const ready = await sendRequest(server.listeners.feed, {
          path: "/ready",
          method: "GET",
        });
        expect(ready.status).toBe(503);
        expect(authority.serving()).toBe(true);
        expect(reply.status).toBe(503);
        expect(isSigned(reply)).toBe(false);
        const message = JSON.parse(reply.bytes.toString());
        expect(message.payload.code).toBe("recovery-paused");
        expect(message.meta.retryMs).toBeUndefined();
      } finally {
        await server.stop();
      }
    },
    30_000,
  );

for (const how of ["answer-lost", "request-lost"] as const)
  test.skipIf(!address)(
    `a host can tell whether a late COMMIT ${how === "answer-lost" ? "was stored" : "paused the Hub"}`,
    async () => {
      await using f = await prepared();
      await using proxy = await cutProxy(f.database.url);
      using authority = await openHub(proxy.url.href, f.anchor, {
        timeoutMs: 2_000,
        onFailure: () => undefined,
      });
      const server = await serveDecision(authority);
      try {
        await proxy.breakAt({ at: "COMMIT\0", how, delayAnswerMs: 1_500 });
        const reply = await sendRequest(
          server.listeners.host,
          joinStatusRequest,
        );
        const ready = await sendRequest(server.listeners.feed, {
          path: "/ready",
          method: "GET",
        });
        const kept = await f.database
          .owner`SELECT grant_rev::int FROM access_revision WHERE p='directory' AND subject=${grant.subject}`;
        const stored = how === "answer-lost";
        expect(await proxy.broken()).toBe(true);
        expect(ready.status).toBe(stored ? 200 : 503);
        expect(kept).toEqual(stored ? [{ grant_rev: grant.revision }] : []);
        expect(reply.status).toBe(503);
        expect(isSigned(reply)).toBe(false);
        const message = JSON.parse(reply.bytes.toString());
        if (stored) {
          expect(message).toMatchObject({
            payload: {
              code: "hub-busy",
              reason: expect.stringContaining("Try again"),
            },
            meta: { retryMs: 2_000 },
          });
          const next = await sendRequest(
            server.listeners.host,
            joinStatusRequest,
          );
          expect(next.status).toBe(200);
          expect(isSigned(next)).toBe(true);
          expect(positionOf(authority)).toBe(1);
        } else {
          expect(message.payload).toEqual({
            code: "recovery-paused",
            reason: "The Hub cannot verify its recovery state",
          });
          expect(message.meta.retryMs).toBeUndefined();
        }
      } finally {
        await server.stop();
      }
    },
    30_000,
  );

/** A Hub in which `stall` lets the next decision be stored, but leaves the
 * reply to it no way to be signed until `free`. */
async function stalling(engine: "SQLite" | "PostgreSQL") {
  await using cleanup = new AsyncDisposableStack();
  const quiet = { onFailure: () => undefined };
  if (engine === "PostgreSQL") {
    const f = cleanup.use(await prepared());
    const proxy = cleanup.use(await cutProxy(f.database.url));
    const authority = cleanup.use(
      await openHub(proxy.url.href, f.anchor, { timeoutMs: 2_000, ...quiet }),
    );
    const owned = cleanup.move();
    return {
      authority,
      async decide<T>(run: () => Promise<T>) {
        await proxy.breakAt({
          at: "COMMIT\0",
          how: "answer-lost",
          delayAnswerMs: 1_500,
        });
        return await run();
      },
      free: () => undefined,
      [Symbol.asyncDispose]: () => owned.disposeAsync(),
    };
  }
  const f = cleanup.use(recoveryFixture());
  const authority = cleanup.use(await open(f, quiet));
  const other = cleanup.use(new Database(f.config.databasePath));
  const owned = cleanup.move();
  return {
    authority,
    /** Another process takes the file as soon as the decision is stored. */
    async decide<T>(run: () => Promise<T>) {
      const decided = await run();
      other.run("BEGIN IMMEDIATE");
      return decided;
    },
    free: () => void other.run("ROLLBACK"),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

for (const engine of ["SQLite", "PostgreSQL"] as const)
  test.skipIf(engine === "PostgreSQL" && !address)(
    `a Hub on ${engine} that cannot sign an admission does not ask the host to repeat it`,
    async () => {
      await using world = await stalling(engine);
      const { authority } = world;
      const consume = await reserveLaunch(authority);
      let isFirst = true;
      const server = await serve(authority, {
        async "effect.consume"({ message }) {
          const { id } = message as EffectConsumeRequest;
          const run = () => authority.consumeEffect(consume);
          const result = await (isFirst ? world.decide(run) : run());
          isFirst = false;
          if (!result.ok) throw new RequestRefusal("already-consumed");
          return {
            status: 200,
            message: {
              kind: "effect.admitted",
              v: 1,
              id: "admitted",
              replyTo: id,
              payload: result.value,
            },
          };
        },
      });
      const send = () =>
        sendRequest(
          server.listeners.host,
          signedRequest(
            hostKey.privateKey,
            "/v1/effect/consume",
            JSON.stringify({
              kind: "effect.consume",
              v: 1,
              id: "consume",
              payload: {
                workId: consume.workId,
                attempt: 1,
                leaseId: "f".repeat(32),
                grantRevision: 1,
                expectedEvidenceRevision: 1,
                reservationId,
                invocationId: consume.invocationId,
                journalTipSeq: consume.journalTipSeq,
                journalTipDigest: consume.journalTipDigest,
              },
            }),
            {
              ...initial,
              incarnation: runner.boot,
              created: Math.floor(
                Temporal.Now.instant().epochMilliseconds / 1_000,
              ),
            },
          ).message,
        );
      try {
        const reply = await send();
        world.free();
        expect(isSigned(reply)).toBe(false);
        expect(authority.effectStatus(reservationId)?.state).toBe(
          "possibly-started",
        );
        // The receipt is lost for good, so a repeat finds only that it was used.
        const repeat = await send();
        expect(isSigned(repeat)).toBe(true);
        expect(JSON.parse(repeat.bytes.toString()).payload.code).toBe(
          "already-consumed",
        );
        const { payload, meta } = JSON.parse(reply.bytes.toString());
        expect(payload).toEqual({
          code: "deadline-passed",
          reason:
            "The Hub could not sign the reply in time. Do not repeat the request. Check first what it did.",
        });
        expect(meta.retryMs).toBeUndefined();
        expect(reply.status).toBe(504);
      } finally {
        await server.stop();
      }
    },
    30_000,
  );

test.each([
  ["join.start", "/v1/join", "deadline-passed"],
  ["join.status", "/v1/join-status", "hub-busy"],
] as const)(
  "an unsigned reply to %s says whether its contract allows a repeat",
  async (kind, path, code) => {
    await using world = await stalling("SQLite");
    const { authority } = world;
    const server = await serve(authority, {
      async [kind]({ message }: HubRequest) {
        const { id, payload } = message as JoinStartRequest | JoinStatusRequest;
        await world.decide(() => authority.recordDirectoryGrant(grant));
        const joinId = "a".repeat(32);
        const { challenge } = payload;
        return {
          status: 200,
          message: {
            kind: kind === "join.start" ? "join.started" : kind,
            v: 1,
            id: "reply",
            replyTo: id,
            payload:
              kind === "join.start"
                ? {
                    joinId,
                    pollToken: JOIN_POLL_TOKEN,
                    userCode: "ABCDEFGH",
                    verificationUri: ORIGIN,
                    pollIntervalMs: 3_000,
                    expiresAtMs: 600_000,
                    challenge,
                  }
                : { joinId, challenge, status: "pending" },
          },
        };
      },
    });
    const keys = freshKeys();
    const start = {
      path,
      body: JSON.stringify({
        kind,
        v: 1,
        id: "join",
        payload: {
          role: "dispatcher",
          hostMode: "dispatcher",
          hostKind: "shared",
          totalSlots: 4,
          label: "runner",
          requestedScope: { repositories: ["acme/app"], queues: ["default"] },
          publicKey: keys.publicKey,
          keyFingerprint: keyFingerprint(keys.publicKey),
          encryptionPublicKey: keys.encryptionPublicKey,
          encryptionKeyFingerprint: keyFingerprint(keys.encryptionPublicKey),
          challenge: "c".repeat(43),
        },
      }),
    };
    try {
      const reply = await sendRequest(
        server.listeners.host,
        kind === "join.start" ? start : joinStatusRequest,
      );
      world.free();
      expect(isSigned(reply)).toBe(false);
      expect(JSON.parse(reply.bytes.toString()).payload.code).toBe(code);
    } finally {
      await server.stop();
    }
  },
);
