// Scope: whole Hubs for the enrollment tests, each with its own database,
// recovery log, key and listeners, plus the real host client that talks to
// them. Both sides share one clock, so a test can move three months.
import type { SpendCaps } from "../../packages/hub/src/storage/launch-spend.ts";
import { SQL } from "bun";
import { strict as assert } from "node:assert";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HostClock,
  HubPin,
} from "../../packages/protocol/src/hub-client.ts";
import {
  joinHub,
  type JoinRequest,
  waitsItOut,
} from "../../packages/dispatcher/src/enrollment/join.ts";
import { hostLifecycle } from "../../packages/dispatcher/src/enrollment/lifecycle.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import type { Enrollment } from "../../packages/protocol/src/enrollment-file.ts";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import type {
  HubIdentityOptions,
  OidcAccess,
} from "../../packages/hub/src/identity/context.ts";
import { createHubIdentity } from "../../packages/hub/src/identity/index.ts";
import type { IntakeDefect } from "../../packages/hub/src/intake/index.ts";
import {
  type ConnectorIntakeOptions,
  connectConnectors,
} from "../../packages/hub/src/program/connectors.ts";
import { hostFeed } from "../../packages/hub/src/offers/feed.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type HostedRecoveryLog,
} from "../../packages/hub/src/recovery-log/port.ts";
import {
  HUB_SCHEMA_VERSION,
  type RunningHub,
  startHub,
} from "../../packages/hub/src/server.ts";
import type { HubHandler } from "../../packages/hub/src/server/types.ts";
import { databaseOf } from "../../packages/hub/src/storage/database.ts";
import type {
  HubRecoveryOptions,
  RecoveredHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import { provisionPostgres } from "../../packages/hub/src/storage/postgres/connection.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import {
  type InTurn,
  type IssueSource,
  takeTurns,
} from "../../packages/hub/src/program/issue-offers.ts";
import { answerActions } from "../../packages/hub/src/viewer/answer-actions.ts";
import { publicationActions } from "../../packages/hub/src/viewer/publication-actions.ts";
import { writeActions } from "../../packages/hub/src/viewer/write-actions.ts";
import { workDispatchActions } from "../../packages/hub/src/viewer/work-dispatch.ts";
import {
  type FeedReadOptions,
  feedReads,
} from "../../packages/hub/src/viewer/feed-reads.ts";
import { deliveredUsageHandler } from "../../packages/hub/src/viewer/delivered-usage.ts";
import { healthTotalsHandler } from "../../packages/hub/src/viewer/health-totals.ts";
import { healthUseHandler } from "../../packages/hub/src/viewer/health-use.ts";
import type { PrioritiesOverview } from "../../packages/hub/src/program/priorities-overview.ts";
import { inboxPostHandlers } from "../../packages/hub/src/viewer/inbox-post.ts";
import { prioritiesStatusHandler } from "../../packages/hub/src/viewer/priorities-status.ts";
import { workDiffHandler } from "../../packages/hub/src/viewer/work-diff.ts";
import type { PullDiffReader } from "../../packages/hub/src/adapters/sources/pull-diff.ts";
import {
  type PullReader,
  pullReaderOf,
} from "../../packages/hub/src/viewer/linked-pulls.ts";
import { workRoundsHandler } from "../../packages/hub/src/viewer/work-rounds.ts";
import { adoptProvider } from "../../packages/hub/src/program/adopt-provider.ts";
import type { SourcesConfig } from "../../packages/hub/src/program/sources-config.ts";
import { rolloutStatusHandler } from "../../packages/hub/src/viewer/rollout-status.ts";
import {
  type PushDeliveryHandle,
  pushTransitionKeysFor,
} from "../../packages/hub/src/push/delivery.ts";
import {
  openOptionalPushStore,
  optionalPushHandlers,
  pushCleanupHooks,
  type PushRuntimeConfig,
  startOptionalPushDelivery,
} from "../../packages/hub/src/push/runtime.ts";
import {
  workReadHandlers,
  type WorkReadOptions,
} from "../../packages/hub/src/viewer/work-reads.ts";
import { viewPositions } from "../../packages/hub/src/viewer/view-positions.ts";
import {
  keyFingerprint,
  type SignedComponents,
  signHostRequest,
  wirePublicKey,
} from "../../packages/protocol/src/host-proof.ts";
import { databaseAt, onPostgres } from "../design/hub-storage-fixture.ts";
import { openHostForwarder } from "./hub-program-install.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { openLocalRecoveryAnchor } from "./recovery-log/local-anchor.ts";

const systemNow = () => Temporal.Now.instant().epochMilliseconds;
const HOST_PACKAGE = "c".repeat(64);
const HUB_PACKAGE = "b".repeat(64);
const MANIFEST = "a".repeat(64);
export const FRONT_SECRET = "f".repeat(32);
export const ORIGIN = "https://hub.example.test";
const listener = { hostname: "127.0.0.1", port: 0 };

/** Reads and names pull requests as the source of the moment does. */
const pullReaderNow = (
  source: IssueSource | (() => IssueSource | undefined) | undefined,
): PullReader => {
  const now = () =>
    pullReaderOf(typeof source === "function" ? source() : source);
  return {
    get refresher() {
      return now().refresher;
    },
    nameOf: (repositoryId) => now().nameOf(repositoryId),
  };
};

/** The same bytes for the same seed, so two Hubs can name everything alike. */
function seededRandom(seed: string) {
  let draw = 0;
  return (size: number) => {
    draw += 1;
    return createHash("sha512")
      .update(`${seed}:${draw}`)
      .digest()
      .subarray(0, size);
  };
}

/** Time stands still until a test advances it, unless it is the real time.
 * `parent` is where its directory goes, by default the temporary directory. */
export function enrollmentScratch({
  realTime = false,
  parent = tmpdir(),
} = {}) {
  const directory = mkdtempSync(join(parent, "jig-enrollment-"));
  let nowMs = 1_800_000_000_000;
  let advancedMs = 0;
  const clock: HostClock = {
    now: realTime ? systemNow : () => nowMs,
    sleep: () => Promise.resolve(),
  };
  return {
    directory,
    clock,
    /** Goes on with `clock`: a Hub trusts no wall time that stands still while
     * more than a few seconds pass. */
    elapsedMs: () => (realTime ? performance.now() : 0) + advancedMs,
    advance(ms: number) {
      nowMs += ms;
      if (ms > 0) advancedMs += ms;
    },
    [Symbol.dispose]: () => rmSync(directory, { recursive: true, force: true }),
  };
}

export type Scratch = ReturnType<typeof enrollmentScratch>;

/** An empty store for the Hub, on the engine that these tests run on. */
async function provisionStore(config: Parameters<typeof provision>[0]) {
  if (!onPostgres) return provision(config);
  const { storeUrl } = await import("./hub-postgres-engine.ts");
  const { databasePath, instance } = config;
  const url = storeUrl(databasePath);
  await provisionPostgres({ url, instance, timeoutMs: 60_000 });
}

/** These cases start after a new Hub's first six minutes: a deadline long past
 * stands for a first start that is over. */
async function endFirstStartHold(config: {
  readonly databasePath: string;
  readonly postgres?: { readonly url: string };
}) {
  if (config.postgres) {
    const db = new SQL(config.postgres.url, { max: 1, connectionTimeout: 5 });
    try {
      await db`UPDATE instance_root SET quarantine_until=1`;
    } finally {
      await db.close({ timeout: 1 });
    }
    return;
  }
  using db = databaseAt(config.databasePath);
  db.run("UPDATE instance_root SET quarantine_until=1");
}

type Rollout = NonNullable<Parameters<typeof createHubIdentity>[0]["rollout"]> &
  Pick<NonNullable<HubRecoveryOptions["start"]>, "cleanStop">;

/** What one start of a Hub does when it takes part in rolling upgrades. */
function rolloutStart(rollout?: Rollout) {
  return {
    rollout,
    recovery: rollout ? { start: rollout } : {},
    async settle(hub: RecoveredHubStorage) {
      if (rollout) assert((await hub.settleHubStart(rollout.hubDigest)).ok);
    },
  };
}

const verifiedHostsOf = (options: {
  dashboardApprovalHosts?: readonly string[];
}) => options.dashboardApprovalHosts ?? [];

/** What the Hub reads of a repository's GitHub policy, as far as a test gives
 * it. */
function githubPolicy({
  githubParking,
  githubCloseLabels,
}: {
  readonly githubParking?: HubIdentityOptions["githubParking"];
  readonly githubCloseLabels?: HubIdentityOptions["githubCloseLabels"];
}) {
  return {
    ...(githubParking ? { githubParking } : {}),
    ...(githubCloseLabels ? { githubCloseLabels } : {}),
  };
}

function fixturePushTransitions(
  options: {
    readonly push?: PushRuntimeConfig;
    readonly pushTransitionKeys?: HubRecoveryOptions["pushTransitionKeys"];
  },
  repositories: Parameters<typeof pushTransitionKeysFor>[0],
) {
  return (
    options.pushTransitionKeys ??
    (options.push ? pushTransitionKeysFor(repositories) : undefined)
  );
}

/** The provider's settings of this start, with their mapping adopted as the
 * program does. */
async function adoptedProvider(
  hub: Pick<RecoveredHubStorage, "adoptGroupGrants">,
  settings: (() => Omit<OidcAccess, "served"> | undefined) | undefined,
  repositories: readonly { readonly repoId: string }[],
  pushStore: Parameters<typeof adoptProvider>[2],
): Promise<OidcAccess | undefined> {
  const oidc = settings?.();
  assert((await adoptProvider(hub, oidc, pushStore)).ok);
  return (
    oidc && { ...oidc, served: () => repositories.map(({ repoId }) => repoId) }
  );
}

async function runCleanupStep(
  done: boolean,
  errors: unknown[],
  step: () => unknown,
): Promise<boolean> {
  if (done) return true;
  try {
    await step();
    return true;
  } catch (error) {
    errors.push(error);
    return false;
  }
}

function throwCollected(errors: readonly unknown[], message: string): void {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new HubFixtureError(message, {
      cause: new AggregateError(errors, message),
    });
}

export async function openHub(
  scratch: Scratch,
  instanceId: string,
  options: {
    readonly seed?: string;
    readonly dashboardApprovalHosts?: readonly string[];
    readonly agentQuestions?: () => boolean;
    readonly signingKey?: KeyObject;
    readonly hostPackage?: string;
    readonly recovery?: Pick<HubRecoveryOptions, "log" | "coordinator">;
    /** When set, the Hub keeps its own store in this PostgreSQL database. */
    readonly postgres?: { readonly url: string };
    readonly offeredTarget?: Parameters<
      typeof createHubIdentity
    >[0]["offeredTarget"];
    /** Overrides the live feed when a test scripts offer delivery. */
    readonly feed?: HubHandler;
    readonly withoutDeclines?: boolean;
    readonly status?: (handle: HubHandler) => HubHandler;
    readonly release?: (handle: HubHandler) => HubHandler;
    /** Wraps each handler for hosts, to see what a host asks. */
    readonly watched?: (kind: string, handle: HubHandler) => HubHandler;
    readonly wrapLog?: (log: HostedRecoveryLog) => HostedRecoveryLog;
    /** What the configuration says about connectors, and the Hub's readers. */
    readonly connectors?: Partial<
      Pick<ConnectorIntakeOptions, "config" | "sources" | "clock">
    >;
    /** The repositories bound to this Hub. */
    readonly repositories?: WorkReadOptions["repositories"];
    /** What the Hub reads of GitHub when an owner decides an effect. */
    readonly workDiff?: PullDiffReader;
    readonly pushTransitionKeys?: HubRecoveryOptions["pushTransitionKeys"];
    readonly forge?: HubIdentityOptions["forge"];
    readonly githubParking?: HubIdentityOptions["githubParking"];
    readonly githubCloseLabels?: HubIdentityOptions["githubCloseLabels"];
    readonly providerRefusal?: HubIdentityOptions["providerRefusal"];
    /** A private Unix socket for the `auth` listener, as behind a front. */
    readonly authSocket?: string;
    /** The address people open, when a test needs another than `ORIGIN`. */
    readonly dashboardOrigin?: string;
    readonly merge?: Omit<
      NonNullable<Parameters<typeof createHubIdentity>[0]["merge"]>,
      "repositories"
    >;
    /** The page's files, as the Hub loads them from the built app. */
    readonly relay?: ReadonlyMap<string, Uint8Array>;
    /** When false, `/sw.js` serves the self-unregistering kill switch. */
    readonly serviceWorker?: boolean;
    /** The label that makes this Hub offer an issue by itself. */
    readonly githubPickupLabel?: string;
    /** The pickup labels that the storage knows from the configuration. */
    readonly pickupLabels?: readonly string[];
    /** Whether the stored claim keys name the source instance. */
    readonly sourceInstanceClaimKeys?: boolean;
    /** The spend caps of metered accounts. */
    readonly spendCaps?: SpendCaps;
    /** Optional source for direct viewer dispatch (`OP-VIEW-21`). */
    /** Without it this Hub serves no declared priorities. */
    readonly prioritiesOverview?: () => PrioritiesOverview;
    readonly dispatchSource?: IssueSource | (() => IssueSource | undefined);
    /** What Health says of the sources, for a Hub that reads them. */
    readonly sourceHealth?: (
      hub: RecoveredHubStorage,
    ) => Parameters<typeof feedReads>[0]["sourceHealth"];
    readonly inTurn?: InTurn;
    /** What each start of a Hub that takes part in rolling upgrades runs. */
    readonly rollout?: () => Rollout;
    /** Leave the Hub's initial recovery quarantine active. */
    readonly quarantine?: boolean;
    /** The company's identity provider, read again at each start. */
    readonly oidc?: () => Omit<OidcAccess, "served"> | undefined;
    /** Optional Web Push configuration (enabled when VAPID key is provided). */
    readonly push?: PushRuntimeConfig;
    /** Optional configured sources for token renewal alarms in Web Push. */
    readonly sources?: SourcesConfig;
    /** Optional repository icon store for browser viewer feeds. */
    readonly repoIcons?: FeedReadOptions["repoIcons"];
  } = {},
) {
  const { dashboardOrigin = ORIGIN, agentQuestions = () => false } = options;
  const config = {
    databasePath: join(scratch.directory, `${instanceId}.sqlite`),
    instance: { instanceId, generation: 1, manifestDigest: MANIFEST },
    pickupLabels: options.pickupLabels ?? [],
    repositories: options.repositories ?? [],
    sourceInstanceClaimKeys: options.sourceInstanceClaimKeys ?? false,
    ...(options.spendCaps ? { spendCaps: options.spendCaps } : {}),
    ...(options.postgres ? { postgres: options.postgres } : {}),
  };
  const database = databaseOf(config);
  if (config.postgres) await database.provision();
  else await provisionStore(config);
  if (!options.quarantine) await endFirstStartHold(config);
  const anchor = openLocalRecoveryAnchor(
    join(scratch.directory, `${instanceId}.anchor`),
    { instanceId, partitions: ["directory", "work"] },
  );
  const signingKey =
    options.signingKey ?? generateKeyPairSync("ed25519").privateKey;
  const random = seededRandom(options.seed ?? instanceId);

  function hostOverrides(handlers: Readonly<Record<string, HubHandler>> = {}) {
    const status = handlers["host.status"];
    const release = handlers["lease.release"];
    return {
      ...(options.feed ? { "host.feed": options.feed } : {}),
      ...(status && options.status
        ? { "host.status": options.status(status) }
        : {}),
      ...(release && options.release
        ? { "lease.release": options.release(release) }
        : {}),
    };
  }

  function hostHandlers(handlers: Readonly<Record<string, HubHandler>> = {}) {
    const { "work.decline": _, ...earlierHost } = handlers;
    return options.withoutDeclines ? earlierHost : handlers;
  }

  function watchedHandlers(handlers: Readonly<Record<string, HubHandler>>) {
    const { watched } = options;
    return watched
      ? Object.fromEntries(
          Object.entries(handlers).map(([kind, handle]) => [
            kind,
            watched(kind, handle),
          ]),
        )
      : handlers;
  }

  const authListener = (path?: string) => (path ? { path } : listener);

  const closeHubStorage = (hub: RecoveredHubStorage) =>
    options.recovery || options.postgres ? hub.stop() : hub[Symbol.dispose]();

  type StartResources = {
    hub?: RecoveredHubStorage | undefined;
    pushStore?: ReturnType<typeof openOptionalPushStore> | undefined;
    hostOffers?: ReturnType<typeof hostFeed> | undefined;
    feed?: ReturnType<typeof feedReads> | undefined;
    server?: RunningHub | undefined;
    notices?: AsyncDisposable | undefined;
    pushDelivery?: PushDeliveryHandle | undefined;
  };
  type ClosedKey = keyof StartResources;
  const closedState = (target: StartResources) =>
    new Set<ClosedKey>(
      (Object.keys(target) as ClosedKey[]).filter((key) => target[key]),
    );

  async function closeInstance(
    target: StartResources,
    open: Set<ClosedKey>,
    errors: unknown[],
    checkDefects?: () => void,
  ) {
    const steps: readonly [ClosedKey, () => unknown][] = [
      ["pushDelivery", () => target.pushDelivery?.stop()],
      ["pushStore", () => target.pushStore?.close()],
      ["hostOffers", () => target.hostOffers?.stop()],
      ["feed", () => target.feed?.[Symbol.dispose]()],
      [
        "server",
        async () => {
          const stopped = await target.server?.stop(1_000);
          assert(stopped?.ok, JSON.stringify(stopped));
        },
      ],
      ["notices", () => target.notices?.[Symbol.asyncDispose]()],
    ];
    for (const [key, step] of steps) {
      if (await runCleanupStep(!open.has(key), errors, step)) open.delete(key);
    }
    if (checkDefects) await runCleanupStep(false, errors, checkDefects);
    const closeHub = () => target.hub && closeHubStorage(target.hub);
    if (await runCleanupStep(!open.has("hub"), errors, closeHub))
      open.delete("hub");
    return open.size === 0;
  }

  async function unwindStart(
    opened: StartResources,
    error: unknown,
  ): Promise<never> {
    const errors: unknown[] = [error];
    await closeInstance(opened, closedState(opened), errors);
    throwCollected(errors, "Hub start failed");
    throw error;
  }

  function buildViewReads(
    views: {
      hub: RecoveredHubStorage;
      viewers: Awaited<ReturnType<typeof createHubIdentity>>["viewers"];
      repositories: typeof config.repositories;
      now: () => number;
      positions: ReturnType<typeof viewPositions>;
    },
    repositoryOf: ReturnType<
      typeof createRecoveredWorkProjection
    >["repositoryOf"],
    rollout: ReturnType<typeof rolloutStart>["rollout"],
    pushStore: ReturnType<typeof openOptionalPushStore>,
    getPushDelivery: () => PushDeliveryHandle | undefined,
    feed: ReturnType<typeof feedReads>,
  ) {
    return {
      ...workReadHandlers(views),
      ...rolloutStatusHandler({ ...views, rollout }),
      ...healthTotalsHandler(views),
      ...deliveredUsageHandler(views),
      ...healthUseHandler(views),
      ...workRoundsHandler(views),
      ...inboxPostHandlers(views),
      ...workDiffHandler({ ...views, workDiff: options.workDiff }),
      ...prioritiesStatusHandler({
        ...views,
        overview: options.prioritiesOverview,
      }),
      ...optionalPushHandlers({
        ...views,
        config: options.push,
        store: pushStore,
        getDelivery: getPushDelivery,
      }),
      ...feed.handlers,
      ...(options.dashboardApprovalHosts
        ? publicationActions({
            ...views,
            repositoryOf,
            generation: config.instance.generation,
            verifiedHosts: options.dashboardApprovalHosts,
          })
        : {}),
      ...writeActions({ ...views, repositoryOf, forge: options.forge }),
      ...answerActions({
        ...views,
        repositoryOf,
        generation: config.instance.generation,
        verifiedHosts: verifiedHostsOf(options),
      }),
      ...(options.dispatchSource
        ? workDispatchActions({
            hub: views.hub,
            viewers: views.viewers,
            source: options.dispatchSource,
            clock: { wallMs: scratch.clock.now },
            random,
            inTurn: options.inTurn ?? takeTurns(),
          })
        : {}),
    };
  }

  async function start(
    port = 0,
    reason: "reconcile" | "restore" = "reconcile",
  ) {
    const opened: StartResources = {};
    try {
      const coordinator = options.recovery?.coordinator ?? anchor;
      const starting = rolloutStart(options.rollout?.());
      const fence = await coordinator.readCoordinator(instanceId);
      assert(fence.ok);
      const log = options.recovery?.log ?? anchor;
      const repositories = options.repositories ?? [];

      const recovered = await database.recover({
        log: options.wrapLog?.(log) ?? log,
        coordinator,
        expectedFence: fence.value,
        reason,
        now: scratch.clock.now,
        ...starting.recovery,
        pushTransitionKeys: fixturePushTransitions(options, repositories),
      });
      assert(recovered.ok, JSON.stringify(recovered));
      const hub = recovered.value;
      opened.hub = hub;
      await starting.settle(hub);
      const pushStore = openOptionalPushStore(
        config.databasePath,
        instanceId,
        options.push,
      );
      opened.pushStore = pushStore;
      const oidc = await adoptedProvider(
        hub,
        options.oidc,
        repositories,
        pushStore,
      );
      assert((await hub.resumeGrants()).ok);
      assert((await hub.repairTrackerAssignees()).ok);
      const { repositoryOf } = createRecoveredWorkProjection({
        storage: hub,
        repositories,
        now: scratch.clock.now,
      });
      let pushDelivery: PushDeliveryHandle | undefined;
      const getPushDelivery = () => pushDelivery;
      const identityOptions = {
        hub,
        instance: config.instance,
        signingKey,
        dashboardOrigin,
        now: scratch.clock.now,
        frontSecret: FRONT_SECRET,
        oidc,
        ...(options.forge ? { forge: options.forge } : {}),
        ...githubPolicy(options),
        random,
        rollout: starting.rollout,
        agentQuestions: agentQuestions(),
        ...(options.dashboardApprovalHosts
          ? { dashboardApprovalHosts: options.dashboardApprovalHosts }
          : {}),
        ...(options.repositories ? { repositoryOf } : {}),
        offeredTarget: options.offeredTarget ?? hub.offeredTarget,
        providerRefusal: options.providerRefusal,
        merge: {
          repositories,
          ...options.merge,
        },
        githubPickupLabel: options.githubPickupLabel,
        pullReader: pullReaderNow(options.dispatchSource),
        ...pushCleanupHooks(pushStore, getPushDelivery),
      };
      const identity = await createHubIdentity(identityOptions);
      const hostOffers = hostFeed(identityOptions);
      opened.hostOffers = hostOffers;
      const defects: IntakeDefect[] = [];
      const connectors = connectConnectors({
        config: { repositories: [], snapshotKeys: [] },
        sources: undefined,
        clock: { ...createSystemClock(), wallMs: scratch.clock.now },
        ...options.connectors,
        storage: hub,
        onDefect: (defect) => defects.push(defect),
      });
      const views = {
        hub,
        viewers: identity.viewers,
        repositories,
        now: scratch.clock.now,
        positions: viewPositions({
          hub,
          repositories,
          now: scratch.clock.now,
        }),
      };
      const feed = feedReads({
        ...views,
        pickupLabels: config.pickupLabels,
        sourceHealth: options.sourceHealth?.(hub),
        ...(options.repoIcons ? { repoIcons: options.repoIcons } : {}),
      });
      opened.feed = feed;
      const viewReads = buildViewReads(
        views,
        repositoryOf,
        starting.rollout,
        pushStore,
        getPushDelivery,
        feed,
      );
      const head = EMPTY_RECOVERY_CHECKPOINT;
      const started = await startHub({
        instanceId,
        recoveryEpoch: hub.fence.recoveryEpoch,
        startup: {
          expectedManifestDigest: MANIFEST,
          expectedPackageDigest: HUB_PACKAGE,
          packageDigest: HUB_PACKAGE,
          compatiblePackageDigests: [options.hostPackage ?? HOST_PACKAGE],
          schemaVersion: HUB_SCHEMA_VERSION,
          recovery: {
            local: head,
            anchor: head,
            recoveryEpoch: hub.fence.recoveryEpoch,
            quarantineEndsAtMs: null,
          },
        },
        listeners: {
          host: { ...listener, port },
          webhooks: listener,
          feed: listener,
          auth: authListener(options.authSocket),
        },
        authMode: "both",
        dashboardOrigin,
        signingKey,
        ...(options.relay ? { relay: options.relay } : {}),
        serviceWorker: options.serviceWorker,
        authority: hub,
        auth: identity.auth,
        handlers: {
          ...identity.handlers,
          host: watchedHandlers({
            ...hostHandlers(identity.handlers.host),
            ...hostOffers.handlers,
            ...connectors.handlers,
            ...hostOverrides(identity.handlers.host),
          }),
          feed: { ...identity.handlers.feed, ...viewReads },
          auth: { ...identity.handlers.auth, ...viewReads },
        },
        onDefect: ({ cause }) => {
          console.error(cause);
        },
        now: scratch.clock.now,
      });
      assert(started.ok, JSON.stringify(started));
      opened.server = started.value;
      const notices = connectors.start();
      opened.notices = notices;
      const pushClock = {
        ...createSystemClock(),
        wallMs: scratch.clock.now,
        monotonicMs: scratch.elapsedMs,
      };
      pushDelivery = startOptionalPushDelivery({
        instanceId,
        dashboardOrigin,
        recoveryEpoch: hub.fence.recoveryEpoch,
        storage: hub,
        repositories,
        sources: options.sources,
        groups: identity.viewers.groups,
        clock: pushClock,
        config: options.push,
        defaultCoalesceMs: 20,
        store: pushStore,
      });
      opened.pushDelivery = pushDelivery;
      return {
        hub,
        identity,
        hostOffers,
        feed,
        server: started.value,
        notices,
        defects,
        pushStore,
        pushDelivery,
        closed: closedState(opened),
      };
    } catch (error) {
      return await unwindStart(opened, error);
    }
  }

  let running: Awaited<ReturnType<typeof start>> | undefined;
  const active = () => running ?? assert.fail("the Hub is stopped");
  async function stop() {
    const current = running;
    if (!current) return;
    const errors: unknown[] = [];
    const done = await closeInstance(current, current.closed, errors, () =>
      assert.deepEqual(current.defects, []),
    );
    if (done) running = undefined;
    throwCollected(errors, "Hub stop failed");
  }

  const forwarder = await openHostForwarder().catch((error) => {
    anchor[Symbol.dispose]();
    throw error;
  });
  const outerClosed = { forwarder: false, anchor: false };
  async function disposeAll(errors: unknown[]) {
    await runCleanupStep(!running, errors, stop);
    const closeFwd = () => forwarder[Symbol.asyncDispose]();
    const closeAnchor = () => anchor[Symbol.dispose]();
    if (await runCleanupStep(outerClosed.forwarder, errors, closeFwd))
      outerClosed.forwarder = true;
    if (await runCleanupStep(outerClosed.anchor, errors, closeAnchor))
      outerClosed.anchor = true;
  }
  try {
    running = await start();
    forwarder.forwardTo(running.server.listeners.host.origin);
  } catch (error) {
    const errors: unknown[] = [error];
    await disposeAll(errors);
    throwCollected(errors, "Hub startup failed");
    throw error;
  }
  return {
    config,
    anchor,
    get hub(): RecoveredHubStorage {
      return active().hub;
    },
    get push() {
      const { pushStore: store, pushDelivery: delivery } = active();
      if (!store || !delivery) return undefined;
      return {
        store,
        flush: () => delivery.flush(),
        stop: (budgetMs?: number) => delivery.stop(budgetMs),
      };
    },
    get admin() {
      return active().identity.administration;
    },
    get handlers() {
      return active().identity.handlers;
    },
    get feed() {
      return active().feed;
    },
    get viewers() {
      return active().identity.viewers;
    },
    get signIn() {
      return active().identity.signIn;
    },
    get listeners() {
      return active().server.listeners;
    },
    get pin(): HubPin {
      return {
        hubUrl: forwarder.origin,
        instanceId,
        hubKeyFingerprint: keyFingerprint(
          wirePublicKey(createPublicKey(signingKey)),
        ),
      };
    },
    async restart(
      port = 0,
      reason?: "reconcile" | "restore",
      whileStopped?: () => void | Promise<void>,
    ) {
      await stop();
      await forwarder.drain();
      await whileStopped?.();
      running = await start(port, reason);
      forwarder.forwardTo(running.server.listeners.host.origin);
    },
    async [Symbol.asyncDispose]() {
      const errors: unknown[] = [];
      await disposeAll(errors);
      throwCollected(errors, "Hub disposal failed");
    },
  };
}

/** The fingerprints a host displays reach the administrator another way. */
export const ignore = () => undefined;

export type TestHub = Awaited<ReturnType<typeof openHub>>;

export const scope = { repositories: ["sample/widgets"], queues: ["default"] };

export const request: JoinRequest = {
  role: "dispatcher",
  hostKind: "shared",
  totalSlots: 4,
  label: "runner",
  scope,
};

/** Every request of an enrolled host as the wire carries it, unsent. */
export function signedBy(
  enrollment: Enrollment,
  hub: HubPin,
  clock: Pick<HostClock, "now">,
  path: string,
  message: object,
  changed: Partial<SignedComponents> = {},
  sending: Pick<RequestInit, "keepalive" | "signal"> = {},
) {
  const body = JSON.stringify(message);
  const createdSec = Math.floor(clock.now() / 1_000);
  const components: SignedComponents = {
    "@method": "POST",
    "@authority": new URL(hub.hubUrl).host,
    "@path": path,
    "@query": "?",
    "content-digest": `sha-256=:${createHash("sha256").update(body).digest("base64")}:`,
    "x-jig-instance-id": enrollment.instanceId,
    "x-jig-credential-id": enrollment.credentialId,
    "x-jig-incarnation": enrollment.incarnation,
    "x-jig-authority-generation": "1",
    "x-jig-recovery-epoch": "0",
    ...changed,
  };
  const signature = signHostRequest(
    components,
    {
      createdSec,
      expiresSec: createdSec + 30,
      nonce: randomBytes(16).toString("base64url"),
    },
    createPrivateKey(enrollment.privateKey),
  );
  const headers = Object.fromEntries(
    Object.entries(components).filter(([name]) => !name.startsWith("@")),
  );
  return async () => {
    const response = await fetch(`${hub.hubUrl}${path}`, {
      ...sending,
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/json",
        ...headers,
        ...signature,
      },
    });
    const reply = (await response.json()) as {
      kind: string;
      payload: { code?: string };
    };
    return { status: response.status, ...reply };
  };
}

export const hello = (previousIncarnation?: string) => ({
  kind: "host.hello",
  v: 1,
  id: "hello",
  payload: {
    hostMode: "dispatcher",
    packageDigest: `sha256:${HOST_PACKAGE}`,
    protocolVersions: [1],
    capabilities: [],
    ownerEligible: false,
    ...(previousIncarnation ? { previousIncarnation } : {}),
  },
});

/** Join as a person does, who asks again when the Hub was too slow to answer.
 * The Hub commits a join on its own thread, so one slow sync of a busy disk
 * takes the request past its deadline. A Hub that enrolled the host before its
 * answer came too late is not asked again: that would leave two hosts. */
export async function joinUntilAnswered(
  host: ReturnType<typeof openHost>,
  asked?: JoinRequest,
) {
  const until = performance.now() + 30_000;
  const active = () =>
    host.hub.admin
      .hosts()
      .filter(({ status }) => status === "active")
      .map(({ hostId }) => hostId);
  for (;;) {
    const before = active();
    try {
      return await host.join(asked);
    } catch (error) {
      if (!waitsItOut(error)) throw error;
      const late = active().filter((hostId) => !before.includes(hostId));
      if (late.length > 0)
        throw new HubFixtureError(
          `The Hub enrolled ${late.join(", ")} but answered too late; a second join would leave two hosts`,
          { cause: error },
        );
      if (performance.now() >= until) throw error;
      await Bun.sleep(250);
    }
  }
}

/** A host with its own private directory and the program's own client. */
export function openHost(
  scratch: Scratch,
  hub: TestHub,
  name = "host",
  hostPackage = HOST_PACKAGE,
) {
  const state = openEnrollmentState(
    join(scratch.directory, name),
    hub.pin.instanceId,
  );
  return {
    state,
    hub,
    ...hostLifecycle(state, hostPackage, scratch.clock),
    /** Join and let the administrator approve what the host displays. */
    join: (
      asked: JoinRequest = request,
      approval: Partial<Parameters<TestHub["admin"]["approve"]>[0]> = {},
    ) => {
      const clock: HostClock = {
        ...scratch.clock,
        async sleep() {
          const [pending] = hub.admin
            .joins()
            .filter(({ status }) => status === "pending");
          if (pending)
            await hub.admin.approve({
              ...pending,
              ownerEligible: true,
              actor: "operator",
              ...approval,
            });
        },
      };
      return joinHub(hub.pin, asked, state, ignore, clock);
    },
  };
}
