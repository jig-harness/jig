import { statSync } from "node:fs";
import { createJsonLinesWriter } from "../adapters/json-lines-writer.ts";
import { createSystemClock } from "../adapters/system-clock.ts";
import { createBoundedLogger, type BoundedLogger } from "../core/logger.ts";
import { startHub } from "../server.ts";
import { openHubStorage } from "../storage/index.ts";
import { provision } from "../storage/program.ts";
import { loadRelay, measurePackage } from "./artifacts.ts";
import { readConfig, type Config } from "./config.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";
import { connectRecovery } from "./recovery.ts";

function openDatabase(storage: Config["storage"]) {
  try {
    statSync(storage.databasePath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      throw new Refusal("unprovisioned-database", error);
    throw new Refusal("storage-unavailable", error);
  }
  return checked("storage-unavailable", () => openHubStorage(storage));
}

// The installed Hub owns the process. Signals only wake the main task,
// which disposes the listeners, recovery log, database and logger in order.
function termination() {
  const stopped = Promise.withResolvers<void>();
  const notify = () => stopped.resolve();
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
  using database = openDatabase(storage);
  await using anchor = await connectRecovery(
    config.recoveryUrl,
    server.instanceId,
    database,
    clock,
    logger,
  );
  const packageDigest = checked("package-incompatible", measurePackage);
  const relay = checked("relay-incompatible", () =>
    loadRelay(config.relayPath, config.expectedRelayDigest),
  );
  using stop = termination();
  const result = await startHub({
    ...server,
    relay,
    signingKey: config.signingKey,
    now: clock.wallMs,
    onDefect: ({ phase, listener, traceId }) =>
      logger.log({
        level: "error",
        event: "hub.defect",
        ...(traceId ? { traceId } : {}),
        fields: { phase, ...(listener ? { listener } : {}) },
      }),
    recoveryEpoch: anchor.recovery.recoveryEpoch,
    startup: {
      packageDigest,
      expectedPackageDigest,
      expectedManifestDigest,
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
  for (const [listener, url] of Object.entries(hub.listeners)) {
    logger.log({
      level: "info",
      event: "hub.listening",
      fields: { listener, port: Number(url.port || 80) },
    });
  }
  console.log(JSON.stringify({ listeners: hub.listeners }));
  await stop.requested;
}

export async function run(command: "start" | "provision", args: string[]) {
  try {
    const [file] = args;
    if (!file || args.length !== 1) throw new Refusal("invalid-configuration");
    const config = checked("invalid-configuration", () => readConfig(file));
    if (command === "provision") {
      checked("storage-unavailable", () => provision(config.storage));
      return;
    }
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
          phase: { codes: ["request", "clock", "startup"] },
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
