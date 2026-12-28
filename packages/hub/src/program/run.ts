import { reviewerHealthFor, reviewerHealthSummary } from "./reviewer-health.ts";
import { enableLoopStalls, observeLoopPass } from "../adapters/loop-stalls.ts";
import { randomBytes } from "node:crypto";
import { createJsonLinesWriter } from "../adapters/json-lines-writer.ts";
import { createSystemClock } from "../adapters/system-clock.ts";
import { createRecoveredWorkProjection } from "../adapters/viewer/recovered-work-projection.ts";
import { createHubIdentity } from "../identity/index.ts";
import type { IntakeDefect } from "../intake/index.ts";
import { createBoundedLogger, type BoundedLogger } from "../core/logger.ts";
import { hostFeed } from "../offers/feed.ts";
import { LOG_FAULT_CODES } from "../recovery-log/sqlite.ts";
import { startHub } from "../server.ts";
import { openAdministration } from "./administration-channel.ts";
import {
  fenceChecks,
  proveStart,
  requirePackage,
  requireProvisioned,
  requireRelay,
  serveOnceAnswered,
} from "./installed.ts";
import { readConfig, type Config } from "./config.ts";
import { connectConnectors } from "./connectors.ts";
import {
  nativeViewerRepositories,
  viewerRepositories,
} from "./connectors-config.ts";
import { createDispatch } from "./dispatch.ts";
import { atStep, checked, diagnostic, Refusal } from "./failure.ts";
import { FAILURE_EVENT } from "./failure-fields.ts";
import { PAUSE_EVENT, reportPause, watchPause } from "./pause-watch.ts";
import {
  githubCloseLabelsFor,
  githubParkingFor,
  type IssueSource,
  takeTurns,
} from "./issue-offers.ts";
import { connectProvider, SIGN_IN_LOG_EVENTS } from "./provider-sign-in.ts";
import { providerRefusalFor } from "./provider-policy.ts";
import {
  ADOPTION_LOG_EVENTS,
  adoptionTrackers,
  logAdoption,
  startAdoptions,
} from "./adoptions.ts";
import { startFollowups } from "./followups.ts";
import { startLapses } from "./lapses.ts";
import { logUnknownWrites, startUnknownWrites } from "./unknown-writes.ts";
import { unknownWrites } from "../effects/unknown-writes.ts";
import { writeActions } from "../viewer/write-actions.ts";
import { startInboxUpkeep } from "./inbox-upkeep.ts";
import { startMeasurementUpkeep } from "./measurement-upkeep.ts";
import { RUN_OUT_LOG_EVENTS, startRunOutWatch } from "./run-out-watch.ts";
import { startPickups } from "./pickups.ts";
import { createRetryTurns } from "./retry-turns.ts";
import { startRounds } from "./rounds.ts";
import { createRolloutCommands, rolloutOptions } from "./rollout-commands.ts";
import {
  createStartupLog,
  STARTUP_LOG_EVENTS,
  type StartupLog,
} from "./startup-log.ts";
import { reserveListeners } from "./ports.ts";
import { provisionHub } from "./provision.ts";
import { connectRecovery } from "./recovery.ts";
import {
  armShutdownDeadline,
  listenerDrainMs,
  reportShutdownDeadline,
  stopStep,
} from "./shutdown.ts";
import { connectPriorities } from "./priorities-command.ts";
import type { ServerWait } from "./server-wait.ts";
import { createTakeOver } from "./take-over.ts";
import { explainingCutOff } from "./unfinished-start.ts";
import { connectSources } from "./sources.ts";
import {
  familyOf,
  faultFields,
  logDeliveryRepair,
  SOURCE_LOG_EVENTS,
  sourceCredential,
  sourceDefect,
} from "./source-log.ts";
import { mergeRepositories } from "./sources-config.ts";
import { namingDamagedRows, startViewerRowCheck } from "./viewer-row-check.ts";
import { feedReads } from "../viewer/feed-reads.ts";
import { pullReaderOf } from "../viewer/linked-pulls.ts";
import { viewPositions } from "../viewer/view-positions.ts";
import { answerActions } from "../viewer/answer-actions.ts";
import { publicationActions } from "../viewer/publication-actions.ts";
import { deliveredUsageHandler } from "../viewer/delivered-usage.ts";
import { healthStallHandler } from "../viewer/health-stall.ts";
import { healthTotalsHandler } from "../viewer/health-totals.ts";
import { healthUseHandler } from "../viewer/health-use.ts";
import { inboxPostHandlers } from "../viewer/inbox-post.ts";
import { prioritiesStatusHandler } from "../viewer/priorities-status.ts";
import { workDiffHandler } from "../viewer/work-diff.ts";
import { workRoundsHandler } from "../viewer/work-rounds.ts";
import { rolloutStatusHandler } from "../viewer/rollout-status.ts";
import { workDispatchActions } from "../viewer/work-dispatch.ts";
import { workReadHandlers } from "../viewer/work-reads.ts";
import {
  type PushDeliveryHandle,
  pushTransitionKeysFor,
} from "../push/delivery.ts";
import {
  createWebhookLedger,
  WEBHOOK_LOG_EVENTS,
  withWebhookRefusals,
} from "./webhook-ledger.ts";
import {
  openOptionalPushStore,
  optionalPushHandlers,
  pushCleanupHooks,
  pushRuntimeConfig,
  startOptionalPushDelivery,
} from "../push/runtime.ts";
import { preparePushSeed } from "../push/seed.ts";

function viewerPickupLabels(s: IssueSource | undefined): string[] {
  return [s?.pickupLabel, s?.linear?.pickupLabel, s?.jira?.pickupLabel].filter(
    (label) => label !== undefined,
  );
}

/** How long each opening of the database waits for a program that is closing
 * it. A slow disk can keep it at that for seconds, and nothing is served yet.
 * A lock that stays ends the start at the first wait. No signal handler is
 * installed before the listeners, so a stop ends a start that waits at once. */
const START_WAIT_MS = 10_000;

// One deadline over the whole stop (listeners, storage, and logger flush),
// cancelled once the flush completes so late socket teardown cannot trigger it.
function createShutdownDeadline(
  shutdownMs: number,
  clock: Pick<ReturnType<typeof createSystemClock>, "monotonicMs">,
) {
  let handle: ReturnType<typeof armShutdownDeadline> | undefined;
  let step = "startup";
  return {
    arm(startedAtMs: number) {
      if (handle !== undefined) return;
      handle = armShutdownDeadline(shutdownMs, () => {
        const milliseconds = Math.max(
          0,
          Math.ceil(clock.monotonicMs() - startedAtMs),
        );
        // Bypass the bounded logger, so a stalled flush cannot lose the step,
        // and kill even when standard error cannot take the records.
        try {
          reportShutdownDeadline(step, milliseconds);
        } finally {
          process.kill(process.pid, "SIGKILL");
        }
      });
    },
    /** Whether somebody asked the Hub to stop. */
    isArmed: () => handle !== undefined,
    step(name: string) {
      step = name;
    },
    [Symbol.dispose]() {
      handle?.cancel();
    },
  };
}

// The installed Hub owns the process. Signals only wake the main task,
// which disposes the listeners, recovery log, database and logger in order.
function termination(
  shutdownMs: number,
  clock: Pick<ReturnType<typeof createSystemClock>, "monotonicMs">,
  armDeadline: (startedAtMs: number) => void,
) {
  const stopped = Promise.withResolvers<Refusal | undefined>();
  let startedAtMs: number | undefined;
  const notify = (reason: Refusal | NodeJS.Signals) => {
    if (startedAtMs !== undefined) return;
    startedAtMs = clock.monotonicMs();
    armDeadline(startedAtMs);
    stopped.resolve(typeof reason === "string" ? undefined : reason);
  };
  const signals = ["SIGTERM", "SIGINT"] as const;
  for (const signal of signals) process.on(signal, notify);
  return {
    requested: stopped.promise,
    end: notify,
    drainMs: () =>
      listenerDrainMs(shutdownMs, startedAtMs, clock.monotonicMs()),
    [Symbol.dispose]() {
      for (const signal of signals) process.off(signal, notify);
    },
  };
}

function recoveryPushTransitions(
  pushConfig: ReturnType<typeof pushRuntimeConfig>,
  repositories: Parameters<typeof pushTransitionKeysFor>[0],
) {
  return pushConfig ? pushTransitionKeysFor(repositories) : undefined;
}

async function capturePushAtStartup(
  ...input: Parameters<typeof preparePushSeed>
): Promise<void> {
  const ready = await observeLoopPass("startup.push-seed", async () => {
    try {
      return await preparePushSeed(...input);
    } catch (error) {
      throw new Refusal("recovery-unavailable", error);
    }
  });
  if (!ready) throw new Refusal("recovery-unavailable");
}

async function serve(
  config: Config,
  clock: ReturnType<typeof createSystemClock>,
  logger: BoundedLogger,
  shutdown: Pick<ReturnType<typeof createShutdownDeadline>, "arm" | "step">,
  loopStalls: ReturnType<typeof enableLoopStalls>,
  startup: StartupLog,
  wait: ServerWait,
) {
  const track = (step: string) => shutdown.step(step);
  const { server, expectedManifestDigest, expectedPackageDigest } = config;
  const storage = { ...config.storage, openWaitMs: START_WAIT_MS };
  await startup.step("startup.verify", () =>
    observeLoopPass("startup.verify", () =>
      explainingCutOff(config, () => requireProvisioned(storage)),
    ),
  );
  const packageDigest = await startup.step("startup.package", () =>
    observeLoopPass("startup.package", () =>
      // Refuse a wrong package before the anchor's fence moves for this start.
      requirePackage(expectedPackageDigest),
    ),
  );
  const hubDigest = `sha256:${packageDigest}`;
  const relay = await startup.step("startup.relay", () => requireRelay(config));
  // Refuse before the anchor's fence moves, which would stop a running hub.
  const reserved = await startup.step("startup.listeners", () =>
    reserveListeners(server.listeners),
  );
  await using _reserved = stopStep(
    track,
    "shutdown.release-listener-reservations",
    reserved,
  );
  const { pushConfig, repositories, nativeRepositories } = await startup.step(
    "startup.repositories",
    () => {
      const pushConfig = pushRuntimeConfig(
        config.vapidKey,
        config.pushFrontTermDays,
      );
      const repositories = mergeRepositories(config.sources);
      // Push delivery reads work through the native bindings, so its startup
      // seed and recovery keys must use the same scope.
      return {
        pushConfig,
        repositories,
        nativeRepositories: nativeViewerRepositories(repositories),
      };
    },
  );
  const checks = {
    hubDigest,
    pushTransitionKeys: recoveryPushTransitions(pushConfig, nativeRepositories),
  };
  const anchor = await startup.step("startup.recovery", () =>
    observeLoopPass("startup.recovery", () =>
      connectRecovery(
        config.recovery,
        storage,
        clock,
        logger,
        "reconcile",
        { ...checks, ...fenceChecks(storage, wait) },
        wait.meet,
      ),
    ),
  );
  await using _anchor = stopStep(track, "shutdown.close-recovery", anchor);
  const { authority } = anchor;
  const pushStore = await startup.step("startup.push-store", () =>
    openOptionalPushStore(
      storage.databasePath,
      storage.instance.instanceId,
      pushConfig,
    ),
  );
  await using _pushStore = stopStep(
    track,
    "shutdown.close-push-store",
    pushStore,
  );
  await startup.step("startup.push-seed", () =>
    capturePushAtStartup(
      authority,
      pushStore,
      nativeRepositories,
      clock.wallMs(),
    ),
  );
  await startup.step("startup.admission", () =>
    observeLoopPass("startup.admission", async () => {
      const settled = await authority.settleHubStart(hubDigest);
      if (!settled.ok) throw new Refusal("recovery-unavailable", settled);
      // People whom a changed group mapping narrows get a new revision before
      // anything they asked for under the wider one is served.
      const adopted = await namingDamagedRows(authority, logger, () =>
        authority.adoptGroupGrants(config.oidc?.groupGrants ?? [], config.oidc),
      );
      if (!adopted.ok) throw new Refusal("recovery-unavailable", adopted);
      // A stop between a revocation and its last partition left work to finish.
      const resumed = await authority.resumeGrants();
      if (!resumed.ok) throw new Refusal("recovery-unavailable", resumed);
      const repaired = await authority.repairTrackerAssignees();
      if (!repaired.ok) throw new Refusal("recovery-unavailable", repaired);
    }),
  );
  const { sources, sourceSecrets } = config;
  const { workRepositories, repositoryOf } = await startup.step(
    "startup.projection",
    () => {
      const workRepositories = viewerRepositories(
        config.connectors,
        repositories,
      );
      const { repositoryOf } = createRecoveredWorkProjection({
        storage: authority,
        repositories: nativeRepositories,
        now: clock.wallMs,
      });
      return { workRepositories, repositoryOf };
    },
  );
  const onDefect = (defect: IntakeDefect) => logger.log(sourceDefect(defect));
  const webhooks = await startup.step("startup.webhooks", () =>
    createWebhookLedger({
      nowMs: clock.wallMs,
      log: (input) => logger.log(input),
    }),
  );
  const intake = await startup.step("startup.sources", () =>
    sources && sourceSecrets
      ? connectSources({
          config: sources,
          secrets: sourceSecrets,
          instanceId: storage.instance.instanceId,
          storage: authority,
          clock,
          fetch: (url, init) => fetch(url, init),
          onDefect,
          onWebhookIgnored: webhooks.ignored,
          onBudgetExhausted: ({ source, retryAtMs }) =>
            logger.log({
              level: "warn",
              event: "hub.source-budget-exhausted",
              fields: { source, retryAtMs },
            }),
          onCredential: (change) => logger.log(sourceCredential(change)),
        })
      : undefined,
  );
  const connectors = await startup.step("startup.connectors", () =>
    connectConnectors({
      config: config.connectors,
      storage: authority,
      clock,
      sources: intake,
      onDefect,
    }),
  );
  const {
    issues: issueSource,
    budgetHealth,
    sourceHealth,
    followupThreads,
    repoIcons,
    workDiff,
    releases,
    forge,
  } = intake ?? {};
  const trackers = adoptionTrackers(issueSource);
  const rollout = rolloutOptions(config, hubDigest);
  let pushDelivery: PushDeliveryHandle | undefined;
  const getPushDelivery = () => pushDelivery;
  const provider = await startup.step("startup.sign-in", () =>
    connectProvider(config, {
      clock,
      logger,
      recoveryEpoch: anchor.recovery.recoveryEpoch,
      served: () => workRepositories.map(({ repoId }) => repoId),
    }),
  );
  await using _provider = stopStep(track, "shutdown.close-provider", provider);
  const identityOptions = {
    hub: authority,
    rollout,
    // A restore moved the generation past the one in the configuration.
    instance: {
      ...storage.instance,
      generation: anchor.authorityGeneration,
    },
    signingKey: config.signingKey,
    dashboardOrigin: server.dashboardOrigin,
    now: clock.wallMs,
    oidc: provider?.access,
    ...(config.frontSecret ? { frontSecret: config.frontSecret } : {}),
    ...(forge ? { forge } : {}),
    followupThreads,
    githubParking: githubParkingFor(issueSource),
    githubCloseLabels: githubCloseLabelsFor(issueSource),
    random: randomBytes,
    dashboardApprovalHosts: config.dashboardApprovalHosts,
    agentQuestions: config.agentQuestions,
    ...(sources?.github ? { repositoryOf } : {}),
    pullReader: pullReaderOf(issueSource),
    githubPickupLabel: issueSource?.pickupLabel,
    offeredTarget: authority.offeredTarget,
    providerRefusal: providerRefusalFor(issueSource),
    merge: { repositories, ...(intake ? { looked: intake.lookAtMerge } : {}) },
    ...pushCleanupHooks(pushStore, getPushDelivery),
  };
  const { identity, hostOffers } = await startup.step(
    "startup.identity",
    async () => {
      const identity = await createHubIdentity(identityOptions);
      return { identity, hostOffers: hostFeed(identityOptions) };
    },
  );
  const { inTurn, priorities, reviewerHealth, feed, viewReads } =
    await startup.step("startup.handlers", () => {
      const views = {
        hub: authority,
        viewers: identity.viewers,
        repositories: trackers.repositories(nativeRepositories),
        now: clock.wallMs,
        positions: viewPositions({
          hub: authority,
          repositories: workRepositories,
          now: clock.wallMs,
        }),
      };
      const inTurn = takeTurns();
      const priorities = connectPriorities(authority, clock, issueSource);
      const pickupLabels = viewerPickupLabels(issueSource);
      const reviewerHealth = reviewerHealthFor(authority, repositories);
      const externalHealth = withWebhookRefusals(
        sourceHealth,
        repositories,
        webhooks,
      );
      const feed = feedReads({
        ...views,
        pickupLabels,
        budgetHealth,
        sourceHealth: (ids) => ({
          ...externalHealth(ids),
          ...reviewerHealthSummary(reviewerHealth(ids)),
        }),
        repoIcons,
      });
      const viewReads = {
        ...workReadHandlers({
          ...views,
          repositories: trackers.repositories(workRepositories),
          roundRepositories: nativeRepositories,
          pickupLabels,
        }),
        ...rolloutStatusHandler({ ...views, rollout }),
        ...healthTotalsHandler(views),
        ...healthStallHandler({ ...views, worst: loopStalls.worst }),
        ...deliveredUsageHandler(views),
        ...healthUseHandler({ ...views, repositories }),
        ...workRoundsHandler(views),
        ...workDiffHandler({ ...views, workDiff }),
        ...prioritiesStatusHandler({
          ...views,
          repositories,
          overview: priorities.overview,
        }),
        ...inboxPostHandlers(views),
        ...optionalPushHandlers({
          ...views,
          config: pushConfig,
          store: pushStore,
          getDelivery: getPushDelivery,
        }),
        ...feed.handlers,
        ...publicationActions({
          ...views,
          repositoryOf,
          verifiedHosts: identityOptions.dashboardApprovalHosts,
          generation: identityOptions.instance.generation,
        }),
        ...writeActions({ ...views, repositoryOf, forge }),
        ...answerActions({
          ...views,
          repositoryOf,
          verifiedHosts: identityOptions.dashboardApprovalHosts,
          generation: identityOptions.instance.generation,
        }),
        ...workDispatchActions({
          hub: authority,
          viewers: identity.viewers,
          source: issueSource,
          clock,
          random: randomBytes,
          inTurn,
        }),
      };
      return { inTurn, priorities, reviewerHealth, feed, viewReads };
    });
  using stop = termination(config.shutdownMs, clock, shutdown.arm);
  await using pause = watchPause({
    clock,
    startedAtMs: startup.sinceMs,
    whenPaused: authority.whenPaused,
    proveStart: () =>
      proveStart(config, storage, clock, logger, authority.fence, checks),
    onReport: reportPause(logger),
    end: stop.end,
  });
  const result = await startup.step("startup.server", () =>
    startHub({
      ...server,
      relay,
      reservations: reserved.servers,
      signingKey: config.signingKey,
      now: clock.wallMs,
      onWebhookRefusal: webhooks.refused,
      onDefect: ({ phase, listener, traceId }) =>
        logger.log({
          level: "error",
          event: "hub.defect",
          ...(traceId ? { traceId } : {}),
          fields: { phase, ...(listener ? { listener } : {}) },
        }),
      authority,
      paused: pause.report,
      auth: {
        ...identity.auth,
        ...(intake ? { webhook: intake.webhook } : {}),
      },
      handlers: {
        ...identity.handlers,
        host: {
          ...identity.handlers.host,
          ...hostOffers.handlers,
          ...connectors.handlers,
        },
        feed: { ...identity.handlers.feed, ...viewReads },
        auth: { ...identity.handlers.auth, ...viewReads },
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
    }),
  );
  if (!result.ok) throw Refusal.listener(result.failure);
  const hub = result.value;
  await using _shutdown = stopStep(track, "shutdown.stop-listeners", {
    async [Symbol.asyncDispose]() {
      // Stop accepting new connections before waking held host polls so every
      // reply closes its keep-alive socket, and bound draining by the budget left.
      const stopping = hub.stop(stop.drainMs());
      hostOffers.stop();
      const outcome = await stopping;
      if (!outcome.ok) throw Refusal.listener(outcome.failure);
    },
  });
  // Ends the held polls before the listeners wait for their requests.
  await using _feed = stopStep(track, "shutdown.stop-feed", feed);
  // Begins once the feed is sure to end with the Hub.
  void feed.warmUp();
  const takeOver = createTakeOver({
    storage: authority,
    clock,
    source: issueSource,
  });
  await using _administration = stopStep(
    track,
    "shutdown.close-administration",
    await startup.step("startup.administration", () =>
      openAdministration(
        {
          databasePath: storage.databasePath,
          instanceId: storage.instance.instanceId,
          fenceToken: authority.fence.coordinatorFenceToken,
        },
        {
          ...identity.administration,
          modelPerformance: authority.modelPerformance,
          reviewerHealth: () => reviewerHealth(),
          releases,
          bindings: intake?.bindings,
          rollout: createRolloutCommands(authority, rollout, hubDigest),
          hasJira: issueSource?.jira !== undefined,
          dispatch: createDispatch({
            storage: authority,
            clock,
            random: randomBytes,
            inTurn,
            source: issueSource,
          }),
          takeOver,
          priorities: priorities.command,
        },
        () =>
          logger.log({
            level: "error",
            event: "hub.defect",
            fields: { phase: "administration" },
          }),
        (record) =>
          logger.log({
            level: "info",
            event: "hub.administration",
            fields: record,
          }),
      ),
    ),
  );
  // Declared after the Hub, so a stop ends the reads before the storage closes.
  await using _schedule = stopStep(
    track,
    "shutdown.stop-sources",
    await startup.step("startup.intake", () => intake?.start()),
  );
  await using _connectors = stopStep(
    track,
    "shutdown.stop-connectors",
    await startup.step("startup.connector-sweep", () => connectors.start()),
  );
  const retries = createRetryTurns({
    storage: authority,
    clock,
    onLongWait: ({ workId, attempt, sinceMs }) =>
      logger.log({
        level: "warn",
        event: "hub.retry-waiting",
        fields: { workId, attempt, sinceMs },
      }),
  });
  const offering = (phase: "pickups" | "rounds" | "followups") => ({
    storage: authority,
    clock,
    random: randomBytes,
    source: issueSource,
    inTurn,
    retries,
    onDefect: () =>
      logger.log({ level: "error", event: "hub.defect", fields: { phase } }),
  });
  await using _pickups = stopStep(
    track,
    "shutdown.stop-pickups",
    await startup.step("startup.pickups", () =>
      startPickups({
        ...offering("pickups"),
        priorities: priorities.order,
      }),
    ),
  );
  await using _adoptions = stopStep(
    track,
    "shutdown.stop-adoptions",
    await startup.step("startup.adoptions", () =>
      startAdoptions({
        storage: authority,
        clock,
        ...trackers.options,
        takeOver,
        onAnswer: logAdoption(logger),
        onDefect: () =>
          logger.log({
            level: "error",
            event: "hub.defect",
            fields: { phase: "adoptions" },
          }),
      }),
    ),
  );
  await using _rounds = stopStep(
    track,
    "shutdown.stop-rounds",
    await startup.step("startup.rounds", () => startRounds(offering("rounds"))),
  );
  await using _followups = stopStep(
    track,
    "shutdown.stop-followups",
    await startup.step("startup.followups", () =>
      startFollowups(offering("followups")),
    ),
  );
  await using _lapses = stopStep(
    track,
    "shutdown.stop-lapses",
    await startup.step("startup.lapses", () =>
      startLapses({
        storage: authority,
        clock,
        onLapse: ({ hostId, attempt, givenBack }) =>
          logger.log({
            level: "warn",
            event: "hub.attempt-lapsed",
            fields: {
              hostId,
              attempt,
              try: givenBack ? "given-back" : "spent",
            },
          }),
        onDefect: () =>
          logger.log({
            level: "error",
            event: "hub.defect",
            fields: { phase: "lapses" },
          }),
      }),
    ),
  );
  await using _unknownWrites = stopStep(
    track,
    "shutdown.stop-unknown-writes",
    await startup.step("startup.unknown-writes", () =>
      startUnknownWrites({
        storage: authority,
        writes: unknownWrites({ hub: authority, forge, now: clock.wallMs }),
        clock,
        ...logUnknownWrites(logger),
      }),
    ),
  );
  await using _inboxUpkeep = stopStep(
    track,
    "shutdown.stop-inbox-upkeep",
    await startup.step("startup.inbox-upkeep", () =>
      startInboxUpkeep({
        clock,
        storage: authority,
        onDefect: ({ cause }) =>
          logger.log({
            level: "error",
            event: "hub.defect",
            fields: { phase: "inbox-upkeep", ...faultFields(cause) },
          }),
      }),
    ),
  );
  await using _runOutWatch = stopStep(
    track,
    "shutdown.stop-run-out-watch",
    await startup.step("startup.run-out-watch", () =>
      startRunOutWatch(config, authority, clock, logger),
    ),
  );
  await using _upkeep = stopStep(
    track,
    "shutdown.stop-measurement-upkeep",
    await startup.step("startup.measurement-upkeep", () =>
      startMeasurementUpkeep({
        clock,
        storage: authority,
        onDefect: ({ partition, cause }) =>
          logger.log({
            level: "error",
            event: "hub.measurement",
            fields: {
              ...(partition === undefined
                ? {}
                : { family: familyOf(partition) }),
              ...faultFields(cause),
            },
          }),
      }),
    ),
  );
  pushDelivery = await startup.step("startup.push", () =>
    observeLoopPass("startup.push", () =>
      startOptionalPushDelivery({
        instanceId: storage.instance.instanceId,
        dashboardOrigin: server.dashboardOrigin,
        recoveryEpoch: anchor.recovery.recoveryEpoch,
        storage: authority,
        repositories: nativeRepositories,
        sources,
        refusals: intake?.credentialRefusals,
        groups: identity.viewers.groups,
        clock,
        config: pushConfig,
        store: pushStore,
        onDefect: () =>
          logger.log({
            level: "error",
            event: "hub.defect",
            fields: { phase: "push" },
          }),
      }),
    ),
  );
  const delivery = pushDelivery;
  // Push disposes before the listeners; give it half of their drain share so
  // a slow send cannot spend the budget the listeners and stores still need.
  await using _push = stopStep(
    track,
    "shutdown.stop-push",
    delivery && {
      [Symbol.asyncDispose]: () =>
        delivery.stop(Math.floor(stop.drainMs() / 2)),
    },
  );
  for (const [listener, url] of Object.entries(hub.listeners)) {
    logger.log({
      level: "info",
      event: "hub.listening",
      fields: { listener, port: Number(url.port || 80) },
    });
  }
  startup.complete();
  await using _viewerRows = stopStep(
    track,
    "shutdown.stop-viewer-row-check",
    startViewerRowCheck(authority, logger),
  );
  logDeliveryRepair(logger, config);
  console.log(
    JSON.stringify({
      listeners: hub.listeners,
      keyFingerprint: identity.keyFingerprint,
    }),
  );
  shutdown.step("serving");
  const ended = await stop.requested;
  if (ended) throw ended;
}

function configFile(args: string[]): string {
  const [file] = args;
  if (!file || args.length !== 1) throw new Refusal("invalid-configuration");
  return file;
}

function startupConfig(
  args: string[],
): { ok: true; config: Config } | { ok: false; error: unknown } {
  try {
    return {
      ok: true,
      config: checked("invalid-configuration", () =>
        readConfig(configFile(args), "start"),
      ),
    };
  } catch (error) {
    return { ok: false, error };
  }
}

export async function run(command: "start" | "provision", args: string[]) {
  const clock = createSystemClock();
  const startedAtMs = clock.monotonicMs();
  try {
    if (command === "provision") {
      await provisionHub(
        checked("invalid-configuration", () =>
          readConfig(configFile(args), "provision"),
        ),
      );
      return;
    }
    const loaded = startupConfig(args);
    const logger = createBoundedLogger({
      clock,
      writer: createJsonLinesWriter(),
      limits: {
        ...(loaded.ok
          ? {
              writeTimeoutMs: Math.max(
                1,
                Math.floor(loaded.config.shutdownMs / 20),
              ),
            }
          : {}),
        failurePauseMs: 1,
      },
      events: {
        "hub.listening": {
          listener: { labels: ["host", "webhooks", "feed", "auth"] },
          port: "finite",
        },
        "hub.delivery-repair": { state: { codes: ["on", "off"] } },
        "hub.stopped": {},
        ...STARTUP_LOG_EVENTS,
        "hub.loop-stall": {
          name: "identifier",
          milliseconds: "finite",
          rows: "finite",
          bytes: "finite",
        },
        "hub.storage-wait": { name: "identifier", milliseconds: "finite" },
        ...WEBHOOK_LOG_EVENTS,
        ...SIGN_IN_LOG_EVENTS,
        ...RUN_OUT_LOG_EVENTS,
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
              "adoptions",
              "lapses",
              "unknown-writes",
              "push",
            ],
          },
          listener: { labels: ["host", "webhooks", "feed", "auth"] },
        },
        ...ADOPTION_LOG_EVENTS,
        "hub.unknown-write-found": { reservationId: "identifier" },
        "hub.attempt-lapsed": {
          hostId: "identifier",
          attempt: "finite",
          try: { codes: ["given-back", "spent"] },
        },
        "hub.retry-waiting": {
          workId: "work-id",
          attempt: "finite",
          sinceMs: "finite",
        },
        ...SOURCE_LOG_EVENTS,
        "hub.source-budget-exhausted": {
          source: "identifier",
          retryAtMs: "finite",
        },
        "hub.measurement": {
          family: { labels: ["repository", "tracker", "work"] },
          fault: "identifier",
          detail: "identifier",
        },
        "hub.recovery": {
          kind: { codes: ["deadline", "database-error", ...LOG_FAULT_CODES] },
        },
        "hub.recovery-copy": {
          state: { codes: ["same-filesystem"] },
        },
        "hub.recovery-failure": FAILURE_EVENT,
        "hub.recovery-pause": PAUSE_EVENT,
        "hub.administration": {
          action: { codes: ["request-reason-remove"] },
          actor: "identifier",
          target: "identifier",
          outcome: { codes: ["removed", "already-removed"] },
        },
      },
    });
    const startup = createStartupLog({
      clock,
      log: (input) => logger.log(input),
      sinceMs: startedAtMs,
      refused: atStep,
    });
    startup.record("startup.config", startedAtMs);
    if (!loaded.ok) {
      await logger.idle();
      throw loaded.error;
    }
    const { config } = loaded;
    using deadline = createShutdownDeadline(config.shutdownMs, clock);
    await using _flush = stopStep(
      (step) => deadline.step(step),
      "shutdown.flush-logger",
      { [Symbol.asyncDispose]: () => logger.idle() },
    );
    const isOver = () => startup.isComplete() || deadline.isArmed();
    const wait = { config, clock, startedAtMs, logger, isOver };
    await serveOnceAnswered(wait, async (wait) => {
      // Flush the last storage timings before reporting a clean stop.
      using loopStalls = enableLoopStalls({
        emit: (fields) =>
          logger.log({
            level: "warn",
            event: "hub.loop-stall",
            fields: { ...fields },
          }),
        emitWait: (fields) =>
          logger.log({
            level: "warn",
            event: "hub.storage-wait",
            fields: { ...fields },
          }),
      });
      await serve(config, clock, logger, deadline, loopStalls, startup, wait);
    });
    logger.log({ level: "info", event: "hub.stopped" });
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
  }
}
