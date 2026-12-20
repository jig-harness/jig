import { randomBytes } from "node:crypto";
import { createJsonLinesWriter } from "../adapters/json-lines-writer.ts";
import { createSystemClock } from "../adapters/system-clock.ts";
import { createHostIdentity } from "../identity/index.ts";
import { createBoundedLogger, type BoundedLogger } from "../core/logger.ts";
import { startHub } from "../server.ts";
import { isBackup } from "../storage/backup.ts";
import { verifyStored } from "../storage/connection.ts";
import { logIsStale } from "../storage/origin.ts";
import { isProvisioned, provision } from "../storage/program.ts";
import { openAdministration } from "./administration-channel.ts";
import { loadRelay, measurePackage } from "./artifacts.ts";
import { readConfig, type Config } from "./config.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";
import { reserveListeners } from "./ports.ts";
import { connectRecovery } from "./recovery.ts";
import { armShutdownDeadline } from "./shutdown.ts";

// Starting never creates a database, and it never adopts one that provisioning
// did not finish: the operator provisions again, which completes it.
function requireProvisioned(storage: Config["storage"]) {
  const { databasePath } = storage;
  // Both checks read the files without opening them as a database, so a log
  // that a replaced database left behind is never applied to its successor.
  if (
    checked(
      "storage-unavailable",
      () => isBackup(databasePath) || logIsStale(databasePath),
    )
  )
    throw Refusal.restore();
  const ready = checked("storage-unavailable", () =>
    isProvisioned(databasePath),
  );
  if (!ready) throw new Refusal("unprovisioned-database");
  // Refuse a foreign or damaged database before the anchor's fence moves.
  checked("storage-unavailable", () => verifyStored(storage));
}

// The installed Hub owns the process. Signals only wake the main task,
// which disposes the listeners, recovery log, database and logger in order.
function termination(shutdownMs: number) {
  const stopped = Promise.withResolvers<void>();
  const notify = () => {
    armShutdownDeadline(shutdownMs, () => {
      console.error(JSON.stringify({ event: "hub.shutdown-deadline" }));
      process.kill(process.pid, "SIGKILL");
    });
    stopped.resolve();
  };
  const signals = ["SIGTERM", "SIGINT"] as const;
  for (const signal of signals) process.on(signal, notify);
  return {
    requested: stopped.promise,
    [Symbol.dispose]() {
      for (const signal of signals) process.off(signal, notify);
    },
  };
}

async function serve(
  config: Config,
  clock: ReturnType<typeof createSystemClock>,
  logger: BoundedLogger,
) {
  const { storage, server, expectedManifestDigest, expectedPackageDigest } =
    config;
  requireProvisioned(storage);
  const packageDigest = checked("package-incompatible", measurePackage);
  // Refuse a wrong package before the anchor's fence moves for this start.
  if (packageDigest !== expectedPackageDigest)
    throw new Refusal("package-incompatible");
  const relay = checked("relay-incompatible", () =>
    loadRelay(config.relayPath, config.expectedRelayDigest),
  );
  // Refuse before the anchor's fence moves, which would stop a running hub.
  await using reserved = await reserveListeners(server.listeners);
  await using anchor = await connectRecovery(
    config.recoveryUrl,
    config.readOperatorUrl,
    storage,
    clock,
    (kind) =>
      logger.log({ level: "error", event: "hub.recovery", fields: { kind } }),
  );
  const { authority } = anchor;
  // A stop between a revocation and its last partition left work to finish.
  const resumed = await authority.resumeGrants();
  if (!resumed.ok) throw new Refusal("recovery-unavailable", resumed);
  const identity = createHostIdentity({
    hub: authority,
    instance: storage.instance,
    signingKey: config.signingKey,
    dashboardOrigin: server.dashboardOrigin,
    quarantine: anchor.recovery,
    now: clock.wallMs,
    random: randomBytes,
  });
  using stop = termination(config.shutdownMs);
  const result = await startHub({
    ...server,
    relay,
    reservations: reserved.servers,
    signingKey: config.signingKey,
    now: clock.wallMs,
    onDefect: ({ phase, listener, traceId }) =>
      logger.log({
        level: "error",
        event: "hub.defect",
        ...(traceId ? { traceId } : {}),
        fields: { phase, ...(listener ? { listener } : {}) },
      }),
    authority,
    auth: identity.auth,
    handlers: { host: identity.handlers },
    recoveryEpoch: anchor.recovery.recoveryEpoch,
    startup: {
      packageDigest,
      expectedPackageDigest,
      expectedManifestDigest,
      compatiblePackageDigests: config.compatiblePackageDigests,
      schemaVersion: anchor.schemaVersion,
      recovery: anchor.recovery,
    },
  });
  if (!result.ok) throw Refusal.listener(result.failure);
  const hub = result.value;
  await using _shutdown = {
    async [Symbol.asyncDispose]() {
      // Reserve time to close both stores and drain the bounded logger.
      const outcome = await hub.stop(Math.floor(config.shutdownMs * 0.8));
      if (!outcome.ok) throw Refusal.listener(outcome.failure);
    },
  };
  await using _administration = await openAdministration(
    {
      databasePath: storage.databasePath,
      instanceId: storage.instance.instanceId,
      fenceToken: authority.fence.coordinatorFenceToken,
    },
    identity.administration,
    () =>
      logger.log({
        level: "error",
        event: "hub.defect",
        fields: { phase: "administration" },
      }),
  );
  for (const [listener, url] of Object.entries(hub.listeners)) {
    logger.log({
      level: "info",
      event: "hub.listening",
      fields: { listener, port: Number(url.port || 80) },
    });
  }
  console.log(
    JSON.stringify({
      listeners: hub.listeners,
      keyFingerprint: identity.keyFingerprint,
    }),
  );
  await stop.requested;
}

export async function run(command: "start" | "provision", args: string[]) {
  try {
    const [file] = args;
    if (!file || args.length !== 1) throw new Refusal("invalid-configuration");
    if (command === "provision") {
      const { storage } = checked("invalid-configuration", () =>
        readConfig(file, "provision"),
      );
      checked("storage-unavailable", () => provision(storage));
      return;
    }
    const config = checked("invalid-configuration", () =>
      readConfig(file, "start"),
    );
    const clock = createSystemClock();
    const logger = createBoundedLogger({
      clock,
      writer: createJsonLinesWriter(),
      limits: {
        writeTimeoutMs: Math.max(1, Math.floor(config.shutdownMs / 20)),
        failurePauseMs: 1,
      },
      events: {
        "hub.listening": {
          listener: { labels: ["host", "webhooks", "feed", "auth"] },
          port: "finite",
        },
        "hub.stopped": {},
        "hub.defect": {
          phase: { codes: ["request", "clock", "startup", "administration"] },
          listener: { labels: ["host", "webhooks", "feed", "auth"] },
        },
        "hub.recovery": { kind: { codes: ["deadline", "database-error"] } },
      },
    });
    await using _flush = { [Symbol.asyncDispose]: () => logger.idle() };
    await serve(config, clock, logger);
    logger.log({ level: "info", event: "hub.stopped" });
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
  }
}
