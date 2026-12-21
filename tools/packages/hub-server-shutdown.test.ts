import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { connect } from "node:net";
import { reserveListeners } from "../../packages/hub/src/program/ports.ts";
import { listenerDrainMs } from "../../packages/hub/src/program/shutdown.ts";
import { startHub } from "../../packages/hub/src/server.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import {
  CLOCK_MS,
  HubFixtureError,
  INSTANCE_ID,
  MANIFEST_DIGEST,
  ORIGIN,
  RECOVERY_EPOCH,
} from "./hub-server-data.ts";

const PACKAGE_DIGEST = "b".repeat(64);
const LOOPBACK = { hostname: "127.0.0.1", port: 0 };
const EMPTY_HEAD = {
  seq: 0,
  digest: `sha256:${createHash("sha256").digest("hex")}`,
};

async function openReservedHub(onRequest: () => Promise<void>) {
  const reserved = await reserveListeners({
    webhooks: LOOPBACK,
    host: LOOPBACK,
    feed: LOOPBACK,
    auth: LOOPBACK,
  });
  const { privateKey } = generateKeyPairSync("ed25519");
  const started = await startHub({
    instanceId: INSTANCE_ID,
    recoveryEpoch: RECOVERY_EPOCH,
    dashboardOrigin: ORIGIN,
    authMode: "hub",
    listeners: {
      webhooks: LOOPBACK,
      host: LOOPBACK,
      feed: LOOPBACK,
      auth: LOOPBACK,
    },
    reservations: reserved.servers,
    signingKey: privateKey,
    now: () => CLOCK_MS,
    auth: {
      webhook: () => true,
    },
    handlers: {
      webhooks: {
        github: async () => {
          await onRequest();
          return { status: 200, message: { accepted: true } };
        },
      },
    },
    startup: {
      packageDigest: PACKAGE_DIGEST,
      expectedPackageDigest: PACKAGE_DIGEST,
      expectedManifestDigest: MANIFEST_DIGEST,
      schemaVersion: HUB_SCHEMA_VERSION,
      recovery: {
        local: EMPTY_HEAD,
        anchor: EMPTY_HEAD,
        recoveryEpoch: RECOVERY_EPOCH,
        quarantineEndsAtMs: null,
      },
    },
  });
  if (!started.ok) {
    await reserved[Symbol.asyncDispose]();
    throw new HubFixtureError(started.failure.reason);
  }
  return { reserved, hub: started.value };
}

function sendKeepAlive(port: number) {
  const body = '{"ok":true}';
  const socket = connect(port, "127.0.0.1");
  const reply = new Promise<string>((resolve, reject) => {
    let text = "";
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
      if (text.includes("\r\n\r\n")) resolve(text);
    });
  });
  socket.once("connect", () => {
    socket.write(
      [
        "POST /webhooks/github HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Content-Type: application/json",
        "Connection: keep-alive",
        `Content-Length: ${Buffer.byteLength(body)}`,
        "",
        body,
      ].join("\r\n"),
    );
  });
  return { socket, reply };
}

test("hub.stop closes keep-alive connections promptly once in-flight replies finish", async () => {
  const arrived = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { reserved, hub } = await openReservedHub(async () => {
    arrived.resolve();
    await finish.promise;
  });
  const port = Number(hub.listeners.webhooks.port);
  const { socket, reply } = sendKeepAlive(port);
  try {
    await arrived.promise;
    const before = performance.now();
    const stopping = hub.stop(3_000);
    finish.resolve();
    const headers = await reply;
    const outcome = await stopping;
    const elapsedMs = performance.now() - before;
    expect(outcome).toEqual({ ok: true, value: undefined });
    expect(headers.toLowerCase()).toContain("connection: close");
    expect(elapsedMs).toBeLessThan(1_000);
  } finally {
    socket.destroy();
    await hub.stop(0);
    await reserved[Symbol.asyncDispose]();
  }
});

test("hub.stop closes already-idle keep-alive connections without waiting for drainMs", async () => {
  const { reserved, hub } = await openReservedHub(async () => undefined);
  const port = Number(hub.listeners.webhooks.port);
  const { socket, reply } = sendKeepAlive(port);
  try {
    await reply;
    const before = performance.now();
    const outcome = await hub.stop(3_000);
    const elapsedMs = performance.now() - before;
    expect(outcome).toEqual({ ok: true, value: undefined });
    expect(elapsedMs).toBeLessThan(1_000);
  } finally {
    socket.destroy();
    await hub.stop(0);
    await reserved[Symbol.asyncDispose]();
  }
});

test("listenerDrainMs bounds listener draining by the remaining shutdown budget", () => {
  expect(listenerDrainMs(2_000, undefined, 10_000)).toBe(1_600);
  expect(listenerDrainMs(2_000, 10_000, 10_500)).toBe(1_200);
  expect(listenerDrainMs(2_000, 10_000, 12_500)).toBe(0);
});
