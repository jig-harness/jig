import { existsSync } from "node:fs";
import { createJsonLinesWriter } from "../adapters/json-lines-writer.ts";
import { createSystemClock } from "../adapters/system-clock.ts";
import { createBoundedLogger, type BoundedLogger } from "../core/logger.ts";
import { type HubStopOutcome, startHub } from "../server.ts";
import { openHubStorage } from "../storage/index.ts";
import { provision } from "../storage/program.ts";
import { loadRelay, measurePackage } from "./artifacts.ts";
import { readConfig, type Config } from "./config.ts";
import { connectRecovery, UnsafeRecovery } from "./recovery.ts";

// Only closed codes cross the process boundary. A parser or driver error
// may contain arbitrary configuration text, including a secret.
class Refusal extends Error {}
function checked<T>(code: string, action: () => T): T {
  try {
    return action();
  } catch {
    throw new Refusal(code);
  }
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
  if (!existsSync(storage.databasePath))
    throw new Refusal("unprovisioned-database");
  using database = checked("foreign-database", () => openHubStorage(storage));
  await using anchor = await connectRecovery(
    config.recoveryUrl,
    server.instanceId,
    database,
    clock,
  ).catch((error: unknown) => {
    throw new Refusal(
      error instanceof UnsafeRecovery
        ? "recovery-unsafe"
        : "recovery-unavailable",
    );
  });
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
    onDefect: () => logger.log({ level: "error", event: "hub.defect" }),
    recoveryEpoch: anchor.recovery.recoveryEpoch,
    startup: {
      packageDigest,
      expectedPackageDigest,
      expectedManifestDigest,
      schemaVersion: anchor.schemaVersion,
      recovery: anchor.recovery,
    },
  });
  if (!result.ok) throw new Refusal(result.failure.code);
  const hub = result.value;
  let outcome: HubStopOutcome;
  try {
    for (const [listener, url] of Object.entries(hub.listeners)) {
      logger.log({
        level: "info",
        event: "hub.listening",
        fields: { listener, port: Number(url.port || 80) },
      });
    }
    console.log(JSON.stringify({ listeners: hub.listeners }));
    await stop.requested;
  } finally {
    // Reserve time to close both stores and drain the bounded logger.
    outcome = await hub.stop(Math.floor(config.shutdownMs * 0.8));
  }
  if (!outcome.ok) throw new Refusal(outcome.failure.code);
}

export async function run(command: "start" | "provision", args: string[]) {
  try {
    const [file] = args;
    if (!file || args.length !== 1) throw new Refusal("invalid-configuration");
    const config = checked("invalid-configuration", () => readConfig(file));
    if (command === "provision") {
      checked("foreign-database", () => provision(config.storage));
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
        "hub.defect": {},
      },
    });
    try {
      await serve(config, clock, logger);
      logger.log({ level: "info", event: "hub.stopped" });
    } finally {
      await logger.idle();
    }
  } catch (error) {
    console.error(error instanceof Refusal ? error.message : "internal-defect");
    process.exitCode = 1;
  }
}
