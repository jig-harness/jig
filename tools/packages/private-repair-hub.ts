// Runs beside an installed Hub bundle: the Hub's storage and source intake
// handlers behind its real signed listener, told what to do over IPC.
import { createPublicKey, generateKeyPairSync } from "node:crypto";

const entry = new URL("hub/main.js", import.meta.url).href;
const {
  createSourceIntakeHandlers,
  HUB_SCHEMA_VERSION,
  recoverHubStorage,
  startHub,
}: typeof import("../../packages/hub/src/main.ts") = await import(entry);
type HubStorage = import("../../packages/hub/src/main.ts").RecoveredHubStorage;

export interface HubSetup {
  readonly databasePath: string;
  readonly instance: {
    readonly instanceId: string;
    readonly generation: number;
    readonly manifestDigest: string;
  };
  readonly incarnation: string;
  readonly recoveryEpoch: number;
  readonly nowMs: number;
  /** The connector's public key, as base64url SPKI. */
  readonly connectorKey: string;
  /** Every internal host route, none of which this connector may reach. */
  readonly closedRoutes: readonly string[];
  readonly checkpoint: { readonly seq: number; readonly digest: string };
  readonly partition: string;
  /** The module and the file of the recovery log that stands in for the
   * independent one. */
  readonly anchorModule: string;
  readonly anchorPath: string;
}

type Use = Parameters<HubStorage["liveApproval"]>[0];
type Reads = Parameters<HubStorage["recordTrustedRead"]>[0];
export type HubCommand =
  | { readonly kind: "item"; readonly target: string }
  | { readonly kind: "approval"; readonly use: Use }
  | {
      readonly kind: "trusted-read";
      readonly target: string;
      readonly read: Omit<Reads, "captured">;
    }
  | { readonly kind: "stop" };

class RepairHubError extends Error {
  override name = "RepairHubError";
}

const isSetup = (value: unknown): value is HubSetup =>
  typeof value === "object" && value !== null && "databasePath" in value;
const setup: unknown = JSON.parse(process.argv[2] ?? "null");
if (!isSetup(setup)) throw new RepairHubError("expected the Hub's setup");
const { instance, partition, nowMs, recoveryEpoch, checkpoint } = setup;
const hubKey = generateKeyPairSync("ed25519");
const now = () => nowMs;
const {
  openLocalRecoveryAnchor,
}: typeof import("./recovery-log/local-anchor.ts") = await import(
  setup.anchorModule
);
const anchor = openLocalRecoveryAnchor(setup.anchorPath, {
  instanceId: instance.instanceId,
  partitions: ["directory", "work"],
});
const fence = await anchor.readCoordinator(instance.instanceId);
if (!fence.ok) throw new RepairHubError(fence.code);
const recovered = await recoverHubStorage(
  { databasePath: setup.databasePath, instance },
  {
    log: anchor,
    coordinator: anchor,
    expectedFence: fence.value,
    reason: "reconcile",
    now,
  },
);
if (!recovered.ok) throw new RepairHubError(recovered.code);
const storage = recovered.value;
const loopback = { hostname: "127.0.0.1", port: 0 };
const connectorKey = createPublicKey({
  key: Buffer.from(setup.connectorKey, "base64url"),
  format: "der",
  type: "spki",
});

const started = await startHub({
  instanceId: instance.instanceId,
  recoveryEpoch,
  listeners: { host: loopback, webhooks: loopback, feed: loopback },
  startup: {
    expectedManifestDigest: instance.manifestDigest,
    expectedPackageDigest: instance.manifestDigest,
    packageDigest: instance.manifestDigest,
    schemaVersion: HUB_SCHEMA_VERSION,
    recovery: {
      local: checkpoint,
      anchor: checkpoint,
      recoveryEpoch,
      quarantineEndsAtMs: null,
    },
  },
  signingKey: hubKey.privateKey,
  now,
  auth: {
    credential: () => ({
      instanceId: instance.instanceId,
      incarnation: setup.incarnation,
      audience: "integration",
      publicKey: connectorKey,
    }),
    recordNonce: () => "recorded",
  },
  handlers: {
    host: {
      ...Object.fromEntries(
        setup.closedRoutes.map((name) => [
          name,
          () => {
            throw new RepairHubError(`dispatched ${name} to a connector`);
          },
        ]),
      ),
      ...createSourceIntakeHandlers({
        storage,
        now,
        readGrant: () => ({
          hostId: "connector",
          revision: 1,
          expiresAtMs: nowMs + 60_000,
          sourceBindings: [
            {
              sourceInstanceId: "forge",
              scope: "owner/repository",
              repositoryId: "repository",
              factFamilies: ["forge"],
            },
          ],
        }),
      }),
    },
  },
});
if (!started.ok) throw new RepairHubError(started.failure.reason);
const hub = started.value;

async function answer(command: Exclude<HubCommand, { kind: "stop" }>) {
  switch (command.kind) {
    case "item":
      return storage.sourceItem(partition, command.target) ?? null;
    case "approval":
      return storage.liveApproval(command.use);
    case "trusted-read":
      return await storage.recordTrustedRead({
        ...command.read,
        captured: storage.captureSourceTarget({
          partition,
          target: command.target,
        }),
      });
  }
}

process.on("message", async (command: HubCommand) => {
  if (command.kind !== "stop") {
    process.send?.(await answer(command));
    return;
  }
  const stopped = await hub.stop();
  await storage.stop();
  anchor[Symbol.dispose]();
  if (!stopped.ok) {
    console.error(stopped.failure);
    process.exitCode = 1;
  }
  process.disconnect?.();
});
process.send?.({
  url: String(hub.listeners.host),
  publicKey: hubKey.publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64url"),
});
