// Scope: real Hub, real SQLite recovery-log anchor, signed ReleaseManifestV2 /
// SignedTransition / SignedRevocation builders, and enrolled host helpers for
// rolling-upgrade end-to-end tests.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DigestSet,
  buildSignedManifestV2,
  buildSignedTransition,
} from "./evidence.ts";
import {
  COMPONENT_RELEASE_LINE,
  type ComponentInventoryState,
  type StepComponentValue,
  type TrustedRoot,
  trustedRootFromKey,
} from "../../../packages/protocol/src/rolling-upgrade/index.ts";
import {
  keyFingerprint,
  wirePublicKey,
} from "../../../packages/protocol/src/host-proof.ts";
import { createRecoveredWorkProjection } from "../../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import { createHubIdentity } from "../../../packages/hub/src/identity/index.ts";
import { hostFeed } from "../../../packages/hub/src/offers/feed.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../../packages/hub/src/recovery-log/port.ts";
import { rolloutAdministration } from "../../../packages/hub/src/rollout/admin.ts";
import { rolloutHostHandlers } from "../../../packages/hub/src/rollout/host-handlers.ts";
import { rolloutViewerHandlers } from "../../../packages/hub/src/rollout/viewer-handler.ts";
import {
  HUB_SCHEMA_VERSION,
  startHub,
} from "../../../packages/hub/src/server.ts";
import {
  type RecoveredHubStorage,
  recoverHubStorage,
} from "../../../packages/hub/src/storage/index.ts";
import { provision } from "../../../packages/hub/src/storage/program.ts";
import { feedReads } from "../../../packages/hub/src/viewer/feed-reads.ts";
import { workReadHandlers } from "../../../packages/hub/src/viewer/work-reads.ts";
import {
  FRONT_SECRET,
  ORIGIN,
  type Scratch,
  enrollmentScratch,
} from "../hub-enrollment-fixture.ts";
import { openLocalRecoveryAnchor } from "../recovery-log/local-anchor.ts";

export { enrollmentScratch, FRONT_SECRET, ORIGIN };

export const hexDigest = (label: string): string =>
  `sha256:${createHash("sha256").update(label).digest("hex")}`;

export const rawHex = (digest: string): string =>
  digest.startsWith("sha256:") ? digest.slice(7) : digest;

export function makeDigestSet(tag: string): DigestSet {
  return {
    hub: hexDigest(`hub-${tag}`),
    front: hexDigest(`front-${tag}`),
    app: hexDigest(`app-${tag}`),
    integration: hexDigest(`integration-${tag}`),
    dispatcher: hexDigest(`dispatcher-${tag}`),
    harness: hexDigest(`harness-${tag}`),
    plugin: hexDigest(`plugin-${tag}`),
    toolPlugins: {
      claude: hexDigest(`plugin-claude-${tag}`),
      codex: hexDigest(`plugin-codex-${tag}`),
    },
  };
}

export function makeReleaseFixture(nowMs = 1_800_000_000_000) {
  const releaseKeys = generateKeyPairSync("ed25519");
  const releaseRootParsed = trustedRootFromKey(releaseKeys.publicKey);
  assert(releaseRootParsed.ok);
  const releaseRoot: TrustedRoot = releaseRootParsed.value;
  const hubKeys = generateKeyPairSync("ed25519");
  const hubRootParsed = trustedRootFromKey(hubKeys.publicKey);
  assert(hubRootParsed.ok);
  const hubRoot: TrustedRoot = hubRootParsed.value;
  const contractDigest = hexDigest("protocol-contract-v1");
  const setA = makeDigestSet("A");
  const setB = makeDigestSet("B");
  const setC = makeDigestSet("C");

  const componentsFrom = (set: DigestSet, ver: string) => [
    {
      component: "hub" as const,
      version: ver,
      digest: set.hub,
      platform: "linux-x64",
      schemaVersion: HUB_SCHEMA_VERSION,
      interfaceVersions: { "host.hello": 2, "viewer.hello": 1 },
    },
    {
      component: "front" as const,
      version: ver,
      digest: set.front,
      platform: "linux-x64",
      optional: true,
      interfaceVersions: { "viewer.hello": 1 },
    },
    {
      component: "app" as const,
      version: ver,
      digest: set.app,
      interfaceVersions: { "viewer.hello": 1 },
    },
    {
      component: "integration" as const,
      version: ver,
      digest: set.integration,
      platform: "linux-x64",
      optional: true,
      interfaceVersions: { "host.hello": 2 },
    },
    {
      component: "dispatcher" as const,
      version: ver,
      digest: set.dispatcher,
      platform: "linux-x64",
      interfaceVersions: { "host.hello": 2 },
    },
    {
      component: "harness" as const,
      version: ver,
      digest: set.harness,
      platform: "linux-x64",
      interfaceVersions: { "harness.handshake": 1 },
    },
    {
      component: "plugin" as const,
      version: ver,
      digest: set.plugin as string,
      interfaceVersions: { "harness.handshake": 1 },
    },
    ...(set.toolPlugins
      ? Object.entries(set.toolPlugins).map(([toolId, d]) => ({
          component: "plugin" as const,
          version: ver,
          digest: d as string,
          toolId,
          interfaceVersions: { "harness.handshake": 1 },
        }))
      : []),
  ];

  const manifestA = buildSignedManifestV2({
    sequence: 1,
    manifestId: "release-a",
    issuedAtMs: nowMs - 10_000,
    protocolContractDigest: contractDigest,
    schemaVersion: HUB_SCHEMA_VERSION,
    viewerExchangeVersions: [1],
    hostExchangeVersions: [1, 2],
    platforms: ["linux-x64", "darwin-arm64"],
    components: componentsFrom(setA, "1.0.0"),
    signingKey: releaseKeys.privateKey,
  });

  const manifestB = buildSignedManifestV2({
    sequence: 2,
    manifestId: "release-b",
    issuedAtMs: nowMs - 5_000,
    protocolContractDigest: contractDigest,
    schemaVersion: HUB_SCHEMA_VERSION,
    viewerExchangeVersions: [1, 2],
    hostExchangeVersions: [1, 2],
    platforms: ["linux-x64", "darwin-arm64"],
    components: componentsFrom(setB, "1.1.0"),
    excludedDependencies: [
      {
        name: "external-reverse-proxy",
        kind: "reverse-proxy",
        identityContractTested: true,
        tlsTermination: true,
        frontHeaders: true,
        trustedClientAddress: true,
      },
    ],
    signingKey: releaseKeys.privateKey,
  });

  const manifestC = buildSignedManifestV2({
    sequence: 3,
    manifestId: "release-c",
    issuedAtMs: nowMs,
    protocolContractDigest: contractDigest,
    schemaVersion: HUB_SCHEMA_VERSION,
    viewerExchangeVersions: [2],
    hostExchangeVersions: [2],
    platforms: ["linux-x64", "darwin-arm64"],
    components: componentsFrom(setC, "1.2.0"),
    signingKey: releaseKeys.privateKey,
  });

  const transitionAB = buildSignedTransition({
    transitionId: "tr-a-to-b",
    sequence: 2,
    kind: "rolling",
    sourceManifestDigest: manifestA.manifestDigest,
    targetManifestDigest: manifestB.manifestDigest,
    source: setA,
    target: setB,
    viewerExchangeVersions: [1, 2],
    viewerOperationVersions: {
      "viewer.hello": 1,
      "viewer.snapshot": 1,
      "viewer.changes": 1,
      "work.list": 1,
      "rollout.status": 1,
    },
    hostExchangeVersions: [2],
    allowedSchemaVersions: [HUB_SCHEMA_VERSION],
    platforms: ["linux-x64", "darwin-arm64"],
    engines: ["sqlite"],
    issuedAtMs: nowMs - 4_000,
    expiresAtMs: nowMs + 7 * 24 * 3_600_000,
    overlapLimitMs: 3_600_000,
    includeReverseSteps: true,
    signingKey: releaseKeys.privateKey,
  });

  const transitionBC = buildSignedTransition({
    transitionId: "tr-b-to-c",
    sequence: 3,
    kind: "rolling",
    predecessorTransitionId: "tr-a-to-b",
    sourceManifestDigest: manifestB.manifestDigest,
    targetManifestDigest: manifestC.manifestDigest,
    source: setB,
    target: setC,
    viewerExchangeVersions: [2],
    viewerOperationVersions: {
      "viewer.hello": 1,
      "viewer.snapshot": 1,
      "viewer.changes": 1,
      "work.list": 1,
      "rollout.status": 1,
    },
    hostExchangeVersions: [2],
    allowedSchemaVersions: [HUB_SCHEMA_VERSION],
    platforms: ["linux-x64", "darwin-arm64"],
    engines: ["sqlite"],
    issuedAtMs: nowMs,
    expiresAtMs: nowMs + 7 * 24 * 3_600_000,
    overlapLimitMs: 3_600_000,
    includeReverseSteps: true,
    signingKey: releaseKeys.privateKey,
  });

  return {
    releaseKeys,
    releaseRoot,
    hubKeys,
    hubRoot,
    setA,
    setB,
    setC,
    manifestA,
    manifestB,
    manifestC,
    transitionAB,
    transitionBC,
  };
}

function buildComponentState(
  component: ComponentInventoryState["component"],
  value: StepComponentValue,
  manifestDigest: string,
  interfaceVersions: Readonly<Record<string, number>>,
  toolId?: string,
): ComponentInventoryState {
  return {
    component,
    releaseLine: COMPONENT_RELEASE_LINE[component],
    ...(toolId !== undefined ? { toolId } : {}),
    status: value === "absent-optional" ? "absent-optional" : "active",
    ...(value !== "absent-optional"
      ? { activeDigest: value, installedDigest: value }
      : {}),
    activeManifestDigest: manifestDigest,
    installedManifestDigest: manifestDigest,
    interfaceVersions,
  };
}

export function hostComponentsFor(
  set: Pick<
    DigestSet,
    "dispatcher" | "harness" | "plugin" | "toolPlugins" | "integration"
  >,
  manifestDigest: string,
  options: {
    readonly includeIntegration?: boolean;
    readonly absentOptional?: boolean;
  } = {},
): ComponentInventoryState[] {
  const list: ComponentInventoryState[] = [
    buildComponentState("dispatcher", set.dispatcher, manifestDigest, {
      "host.hello": 2,
    }),
    buildComponentState("harness", set.harness, manifestDigest, {
      "harness.handshake": 1,
    }),
    buildComponentState("plugin", set.plugin, manifestDigest, {
      "harness.handshake": 1,
    }),
  ];
  for (const [toolId, val] of Object.entries(set.toolPlugins ?? {})) {
    list.push(
      buildComponentState(
        "plugin",
        val,
        manifestDigest,
        { "harness.handshake": 1 },
        toolId,
      ),
    );
  }
  if (options.absentOptional) {
    list.push(
      {
        component: "front",
        releaseLine: COMPONENT_RELEASE_LINE.front,
        status: "absent-optional",
        interfaceVersions: {},
      },
      {
        component: "integration",
        releaseLine: COMPONENT_RELEASE_LINE.integration,
        status: "absent-optional",
        interfaceVersions: {},
      },
    );
  } else if (options.includeIntegration) {
    list.push(
      buildComponentState("integration", set.integration, manifestDigest, {
        "host.hello": 2,
      }),
    );
  }
  return list;
}

export async function openRollingHub(
  scratch: Scratch,
  options: {
    readonly instanceId?: string;
    readonly manifestDigest: string;
    readonly hubPackageDigest: string;
    readonly hostPackageDigest: string;
    readonly frontPackageDigest?: string;
    readonly signingKey?: KeyObject;
    readonly trustRoots: readonly TrustedRoot[];
    readonly repositories?: readonly {
      readonly repositoryId: string;
      readonly repoId: string;
    }[];
  },
) {
  const instanceId = options.instanceId ?? "hub-rolling-test";
  const signingKey =
    options.signingKey ?? generateKeyPairSync("ed25519").privateKey;
  const databasePath = join(scratch.directory, `${instanceId}.sqlite`);
  const anchorDir = join(scratch.directory, `${instanceId}.anchor`);
  let currentManifestHex = rawHex(options.manifestDigest);
  let currentHubPkg = options.hubPackageDigest;
  let currentFrontPkg = options.frontPackageDigest;
  const config = {
    databasePath,
    instance: {
      instanceId,
      generation: 1,
      manifestDigest: currentManifestHex,
    },
  };
  provision(config);
  {
    using db = new Database(databasePath, { readwrite: true });
    db.run("UPDATE instance_root SET quarantine_until=1");
  }
  const anchor = openLocalRecoveryAnchor(anchorDir, {
    instanceId,
    partitions: ["directory", "work"],
  });
  const repositories = options.repositories ?? [
    {
      repositoryId: "repo-sample-widgets",
      repoId: "sample/widgets",
    },
  ];
  const listener = { hostname: "127.0.0.1", port: 0 };

  async function start(opts?: {
    readonly reason?: "reconcile" | "restore";
    readonly manifestDigest?: string;
    readonly previousManifestDigest?: string;
    readonly hubPackageDigest?: string;
    readonly frontPackageDigest?: string;
    readonly databasePath?: string;
    readonly hostPort?: number;
    readonly handover?: {
      readonly previousCleanStop: boolean;
      readonly enforceContinuity?: boolean;
    };
  }) {
    if (opts?.manifestDigest) currentManifestHex = rawHex(opts.manifestDigest);
    if (opts?.hubPackageDigest) currentHubPkg = opts.hubPackageDigest;
    if (opts?.frontPackageDigest !== undefined)
      currentFrontPkg = opts.frontPackageDigest;
    const fence = await anchor.readCoordinator(instanceId);
    assert(fence.ok);
    const dbPath = opts?.databasePath ?? databasePath;
    const storageCfg = {
      databasePath: dbPath,
      instance: {
        instanceId,
        generation: 1,
        manifestDigest: currentManifestHex,
        ...(opts?.previousManifestDigest
          ? { previousManifestDigest: rawHex(opts.previousManifestDigest) }
          : {}),
      },
    };
    const recovered = await recoverHubStorage(storageCfg, {
      log: anchor,
      coordinator: anchor,
      expectedFence: fence.value,
      reason: opts?.reason ?? "reconcile",
      now: scratch.clock.now,
      ...(opts?.handover ? { handover: opts.handover } : {}),
    });
    assert(recovered.ok, JSON.stringify(recovered));
    const hub = recovered.value;
    assert((await hub.resumeGrants()).ok);
    if (hub.completedHandoverId) {
      await hub.completePlannedHandover(hub.completedHandoverId, "hub-startup");
    }
    const { repositoryOf } = createRecoveredWorkProjection({
      storage: hub,
      repositories,
      now: scratch.clock.now,
    });
    const identityOptions = {
      hub,
      instance: {
        ...storageCfg.instance,
        generation: 1 + hub.fence.recoveryEpoch,
      },
      signingKey,
      dashboardOrigin: ORIGIN,
      now: scratch.clock.now,
      frontSecret: FRONT_SECRET,
      random: randomBytes,
      repositoryOf,
      offeredTarget: hub.offeredTarget,
      merge: {
        repositories,
      },
    };
    const identity = await createHubIdentity(identityOptions);
    const rolloutHost = rolloutHostHandlers({
      ...identityOptions,
      hubSigningKey: signingKey,
      hubPackageDigest: currentHubPkg,
      ...(currentFrontPkg ? { frontPackageDigest: currentFrontPkg } : {}),
    });
    const rolloutViewer = rolloutViewerHandlers(identityOptions);
    const rolloutAdmin = rolloutAdministration({
      ...identityOptions,
      trustRoots: options.trustRoots,
    });
    const hostOffers = hostFeed(identityOptions);
    const views = {
      hub,
      viewers: identity.viewers,
      repositories,
      now: scratch.clock.now,
    };
    const feed = feedReads(views);
    const viewReads = {
      ...workReadHandlers(views),
      ...feed.handlers,
    };
    const head = EMPTY_RECOVERY_CHECKPOINT;
    const started = await startHub({
      instanceId,
      recoveryEpoch: hub.fence.recoveryEpoch,
      startup: {
        expectedManifestDigest: currentManifestHex,
        expectedPackageDigest: rawHex(currentHubPkg),
        packageDigest: rawHex(currentHubPkg),
        compatiblePackageDigests: [rawHex(options.hostPackageDigest)],
        schemaVersion: HUB_SCHEMA_VERSION,
        recovery: {
          local: head,
          anchor: head,
          recoveryEpoch: hub.fence.recoveryEpoch,
          quarantineEndsAtMs: hub.quarantine().endsAtMs,
        },
      },
      listeners: {
        host: { hostname: "127.0.0.1", port: opts?.hostPort ?? 0 },
        webhooks: listener,
        feed: listener,
        auth: listener,
      },
      authMode: "both",
      dashboardOrigin: ORIGIN,
      signingKey,
      authority: hub,
      auth: identity.auth,
      handlers: {
        ...identity.handlers,
        host: {
          ...identity.handlers.host,
          ...rolloutHost.host,
          ...hostOffers.handlers,
        },
        feed: {
          ...identity.handlers.feed,
          ...rolloutViewer.feed,
          ...viewReads,
        },
        auth: {
          ...identity.handlers.auth,
          ...rolloutViewer.auth,
          ...viewReads,
        },
      },
      now: scratch.clock.now,
    });
    assert(started.ok, JSON.stringify(started));
    return {
      hub,
      identity,
      rolloutAdmin,
      hostOffers,
      feed,
      server: started.value,
    };
  }

  let running = await start();
  async function stop(clean = true) {
    running.hostOffers.stop();
    running.feed[Symbol.dispose]();
    await running.server.stop(1_000);
    if (clean) await running.hub.stop();
    else running.hub[Symbol.dispose]();
  }

  return {
    databasePath,
    anchor,
    signingKey,
    get hub(): RecoveredHubStorage {
      return running.hub;
    },
    get admin() {
      return running.identity.administration;
    },
    get rollout() {
      return running.rolloutAdmin;
    },
    get viewers() {
      return running.identity.viewers;
    },
    get listeners() {
      return running.server.listeners;
    },
    get pin() {
      return {
        hubUrl: running.server.listeners.host.origin,
        instanceId,
        hubKeyFingerprint: keyFingerprint(
          wirePublicKey(createPublicKey(signingKey)),
        ),
      };
    },
    backupTo(path: string) {
      using db = new Database(databasePath, { readonly: true });
      db.query("VACUUM INTO ?").run(path);
    },
    async restart(
      opts?: Parameters<typeof start>[0] & { readonly clean?: boolean },
    ) {
      const hostPort = Number(running.server.listeners.host.port);
      await stop(opts?.clean ?? true);
      running = await start({ hostPort, ...opts });
    },
    async [Symbol.asyncDispose]() {
      await stop(true);
      anchor[Symbol.dispose]();
    },
  };
}

export function tempWorkDir(prefix = "jig-rolling-"): {
  readonly dir: string;
  [Symbol.dispose](): void;
} {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
}
