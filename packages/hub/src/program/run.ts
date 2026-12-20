import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createJsonLinesWriter } from "../adapters/json-lines-writer.ts";
import { createSystemClock } from "../adapters/system-clock.ts";
import { createRecoveredWorkProjection } from "../adapters/viewer/recovered-work-projection.ts";
import { createHubIdentity } from "../identity/index.ts";
import { rolloutAdministration } from "../rollout/admin.ts";
import { rolloutHostHandlers } from "../rollout/host-handlers.ts";
import { rolloutViewerHandlers } from "../rollout/viewer-handler.ts";
import type { IntakeDefect } from "../intake/index.ts";
import type { LogInput } from "../core/log-record.ts";
import { createBoundedLogger, type BoundedLogger } from "../core/logger.ts";
import { hostFeed } from "../offers/feed.ts";
import { LOG_FAULT_CODES } from "../recovery-log/sqlite.ts";
import { startHub } from "../server.ts";
import { verifyStored } from "../storage/connection.ts";
import { inspectDatabase } from "../storage/origin.ts";
import { isProvisioned } from "../storage/program.ts";
import { openAdministration } from "./administration-channel.ts";
import { loadRelay, measurePackage } from "./artifacts.ts";
import { readConfig, type Config } from "./config.ts";
import { connectConnectors } from "./connectors.ts";
import { createDispatch } from "./dispatch.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";
import { FAILURE_EVENT } from "./failure-fields.ts";
import { takeTurns } from "./issue-offers.ts";
import { startFollowups } from "./followups.ts";
import { startMeasurementUpkeep } from "./measurement-upkeep.ts";
import { startPickups } from "./pickups.ts";
import { startRounds } from "./rounds.ts";
import { reserveListeners } from "./ports.ts";
import { provisionHub } from "./provision.ts";
import { connectRecovery } from "./recovery.ts";
import { armShutdownDeadline } from "./shutdown.ts";
import { connectSources } from "./sources.ts";
import { feedReads } from "../viewer/feed-reads.ts";
import { publicationActions } from "../viewer/publication-actions.ts";
import { workReadHandlers } from "../viewer/work-reads.ts";

// Starting never creates a database, and it never adopts one that provisioning
// did not finish: the operator provisions again, which completes it.
function requireProvisioned(storage: Config["storage"]) {
  const { databasePath } = storage;
  // A log that a replaced database left behind is not part of its successor.
  if (
    existsSync(databasePath) &&
    checked(
      "storage-unavailable",
      () => inspectDatabase(databasePath).foreignLog,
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

const FAMILY: Readonly<Record<string, string>> = {
  repo: "repository",
  tracker: "tracker",
};

/** The leading codes of a cause, never the prose behind them. */
function faultFields(cause: string) {
  const [fault = "", detail = ""] = cause.split(/[\s:]+/);
  return { fault, ...(detail === "" ? {} : { detail }) };
}

/** The kind of a partition, which says nothing about the repository itself. */
const familyOf = (partition: string) =>
  FAMILY[partition.split(":")[0] ?? ""] ?? "work";

/** What the log may keep of an intake fault: its step, the kind of partition
 * and the leading codes of its cause. */
function sourceDefect({ stage, partition, cause }: IntakeDefect): LogInput {
  return {
    level: "error",
    event: "hub.source",
    fields: {
      stage,
      family: familyOf(partition),
      ...faultFields(cause),
    },
  };
}

/** Say whether GitHub is asked to send the deliveries this Hub missed again. */
function logDeliveryRepair(logger: BoundedLogger, { sources }: Config) {
  if (sources?.github)
    logger.log({
      level: "info",
      event: "hub.delivery-repair",
      fields: { state: sources.github.app ? "on" : "off" },
    });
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
    config.recovery,
    storage,
    clock,
    logger,
  );
  const { authority } = anchor;
  // A stop between a revocation and its last partition left work to finish.
  const resumed = await authority.resumeGrants();
  if (!resumed.ok) throw new Refusal("recovery-unavailable", resumed);
  const { sources, sourceSecrets } = config;
  const repositories = (sources?.github?.repositories ?? []).map(
    ({ repositoryId, owner, name }) => ({
      repositoryId,
      repoId: `${owner}/${name}`.toLowerCase(),
    }),
  );
  const { repositoryOf } = createRecoveredWorkProjection({
    storage: authority,
    repositories,
    now: clock.wallMs,
  });
  const onDefect = (defect: IntakeDefect) => logger.log(sourceDefect(defect));
  const intake =
    sources && sourceSecrets
      ? connectSources({
          config: sources,
          secrets: sourceSecrets,
          instanceId: storage.instance.instanceId,
          storage: authority,
          clock,
          fetch: (url, init) => fetch(url, init),
          onDefect,
        })
      : undefined;
  const connectors = connectConnectors({
    config: config.connectors,
    storage: authority,
    clock,
    sources: intake,
    onDefect,
  });
  const issueSource = intake?.issues;
  const identityOptions = {
    hub: authority,
    // A restore moved the generation past the one in the configuration.
    instance: {
      ...storage.instance,
      generation: anchor.authorityGeneration,
    },
    signingKey: config.signingKey,
    dashboardOrigin: server.dashboardOrigin,
    now: clock.wallMs,
    ...(config.frontSecret ? { frontSecret: config.frontSecret } : {}),
    ...(intake?.forge ? { forge: intake.forge } : {}),
    random: randomBytes,
    dashboardApprovalHosts: config.dashboardApprovalHosts,
    ...(sources?.github ? { repositoryOf } : {}),
    githubPickupLabel: issueSource?.pickupLabel,
    offeredTarget: authority.offeredTarget,
    merge: { repositories },
  };
  const identity = await createHubIdentity(identityOptions);
  const rolloutHost = rolloutHostHandlers({
    ...identityOptions,
    hubSigningKey: config.signingKey,
    hubPackageDigest: `sha256:${packageDigest}`,
  });
  const rolloutViewer = rolloutViewerHandlers(identityOptions);
  const rolloutAdmin = rolloutAdministration({
    ...identityOptions,
    trustRoots: config.rolloutTrustRoots,
  });
  if (authority.completedHandoverId) {
    await authority.completePlannedHandover(
      authority.completedHandoverId,
      "hub-startup",
    );
  }
  await authority.upsertRolloutInventory({
    installationId: "hub",
    label: storage.instance.instanceId,
    role: "hub",
    platform: `${process.platform}-${process.arch}`,
    scopes: repositories.map((r) => r.repoId),
    status: "active",
    components: [
      {
        component: "hub",
        releaseLine: "hub-v",
        status: "active",
        activeDigest: `sha256:${packageDigest}`,
        installedDigest: `sha256:${packageDigest}`,
        activeManifestDigest: `sha256:${expectedManifestDigest}`,
        installedManifestDigest: `sha256:${expectedManifestDigest}`,
        interfaceVersions: { "host.hello": 2, "viewer.hello": 1 },
        schemaVersion: anchor.schemaVersion,
      },
      {
        component: "app",
        releaseLine: "hub-v",
        status: "active",
        activeDigest: `sha256:${config.expectedRelayDigest}`,
        installedDigest: `sha256:${config.expectedRelayDigest}`,
        activeManifestDigest: `sha256:${expectedManifestDigest}`,
        installedManifestDigest: `sha256:${expectedManifestDigest}`,
        interfaceVersions: { "viewer.hello": 1 },
      },
    ],
    outstandingJobs: 0,
    drainingJobs: 0,
    lastContactAtMs: clock.wallMs(),
    lastCheckAtMs: clock.wallMs(),
    activeManifestDigest: `sha256:${expectedManifestDigest}`,
    schemaVersion: anchor.schemaVersion,
  });
  const hostOffers = hostFeed(identityOptions);
  const views = {
    hub: authority,
    viewers: identity.viewers,
    repositories,
    now: clock.wallMs,
  };
  const feed = feedReads(views);
  const viewReads = {
    ...workReadHandlers(views),
    ...feed.handlers,
    ...publicationActions({
      ...views,
      repositoryOf,
      verifiedHosts: identityOptions.dashboardApprovalHosts,
      generation: identityOptions.instance.generation,
    }),
  };
  using stop = termination(config.shutdownMs);
  let webhookRefusals = 0;
  const result = await startHub({
    ...server,
    relay,
    reservations: reserved.servers,
    signingKey: config.signingKey,
    now: clock.wallMs,
    onWebhookRefusal: (code, status) =>
      logger.log({
        level: "warn",
        event: "hub.webhook.refused",
        fields: { code, status, count: ++webhookRefusals },
      }),
    onDefect: ({ phase, listener, traceId }) =>
      logger.log({
        level: "error",
        event: "hub.defect",
        ...(traceId ? { traceId } : {}),
        fields: { phase, ...(listener ? { listener } : {}) },
      }),
    authority,
    auth: {
      ...identity.auth,
      ...(intake ? { webhook: intake.webhook } : {}),
    },
    handlers: {
      ...identity.handlers,
      host: {
        ...identity.handlers.host,
        ...rolloutHost.host,
        ...hostOffers.handlers,
        ...connectors.handlers,
      },
      feed: { ...identity.handlers.feed, ...rolloutViewer.feed, ...viewReads },
      auth: { ...identity.handlers.auth, ...rolloutViewer.auth, ...viewReads },
      ...(intake ? { webhooks: intake.handlers } : {}),
    },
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
      hostOffers.stop();
      // Reserve time to close both stores and drain the bounded logger.
      const outcome = await hub.stop(Math.floor(config.shutdownMs * 0.8));
      if (!outcome.ok) throw Refusal.listener(outcome.failure);
    },
  };
  const inTurn = takeTurns();
  // Ends the held polls before the listeners wait for their requests.
  using _feed = feed;
  await using _administration = await openAdministration(
    {
      databasePath: storage.databasePath,
      instanceId: storage.instance.instanceId,
      fenceToken: authority.fence.coordinatorFenceToken,
    },
    {
      ...identity.administration,
      rollout: rolloutAdmin,
      dispatch: createDispatch({
        storage: authority,
        clock,
        random: randomBytes,
        inTurn,
        source: issueSource,
      }),
    },
    () =>
      logger.log({
        level: "error",
        event: "hub.defect",
        fields: { phase: "administration" },
      }),
  );
  // Declared after the Hub, so a stop ends the reads before the storage closes.
  await using _schedule = intake?.start();
  await using _connectors = connectors.start();
  const offering = (phase: "pickups" | "rounds" | "followups") => ({
    storage: authority,
    clock,
    random: randomBytes,
    source: issueSource,
    inTurn,
    onDefect: () =>
      logger.log({ level: "error", event: "hub.defect", fields: { phase } }),
  });
  await using _pickups = startPickups(offering("pickups"));
  await using _rounds = startRounds(offering("rounds"));
  await using _followups = startFollowups(offering("followups"));
  await using _upkeep = startMeasurementUpkeep({
    clock,
    storage: authority,
    onDefect: ({ partition, cause }) =>
      logger.log({
        level: "error",
        event: "hub.measurement",
        fields: {
          ...(partition === undefined ? {} : { family: familyOf(partition) }),
          ...faultFields(cause),
        },
      }),
  });
  for (const [listener, url] of Object.entries(hub.listeners)) {
    logger.log({
      level: "info",
      event: "hub.listening",
      fields: { listener, port: Number(url.port || 80) },
    });
  }
  logDeliveryRepair(logger, config);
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
      await provisionHub(
        checked("invalid-configuration", () => readConfig(file, "provision")),
      );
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
        "hub.delivery-repair": { state: { codes: ["on", "off"] } },
        "hub.stopped": {},
        "hub.webhook.refused": {
          code: "identifier",
          status: "finite",
          count: "finite",
        },
        "hub.defect": {
          phase: {
            codes: [
              "request",
              "clock",
              "startup",
              "administration",
              "pickups",
              "rounds",
              "followups",
            ],
          },
          listener: { labels: ["host", "webhooks", "feed", "auth"] },
        },
        "hub.source": {
          stage: {
            codes: ["delivery", "drain", "read", "refresh", "repair", "scope"],
          },
          family: { labels: ["repository", "tracker", "work"] },
          fault: "identifier",
          detail: "identifier",
        },
        "hub.measurement": {
          family: { labels: ["repository", "tracker", "work"] },
          fault: "identifier",
          detail: "identifier",
        },
        "hub.recovery": {
          kind: { codes: ["deadline", "database-error", ...LOG_FAULT_CODES] },
        },
        "hub.recovery-failure": FAILURE_EVENT,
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
