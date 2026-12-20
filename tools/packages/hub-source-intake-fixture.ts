/** A running Hub with the source intake handlers and one signed connector. */
import { expect } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { host } from "../../packages/protocol/src/bindings/host.ts";
import {
  integration,
  readReply,
  writeRequest,
} from "../../packages/protocol/src/bindings/integration.ts";
import {
  type CiObservation,
  type ForgeObservation,
  type IntakeAcceptedReply,
  isIntakeAcceptedReply,
  type TrackerObservation,
} from "../../packages/protocol/src/contract/entry.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import { HUB_SCHEMA_VERSION, startHub } from "../../packages/hub/src/server.ts";
import type { IntegrationIntakeGrant } from "../../packages/hub/src/server/connector-grant.ts";
import {
  createSourceIntakeHandlers,
  type SourceIntakeOptions,
} from "../../packages/hub/src/server/intake.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { fixture } from "../design/hub-storage-fixture.ts";
import { openLocalRecoveryAnchor } from "./recovery-log/local-anchor.ts";
import {
  CLOCK_MS,
  INCARNATION,
  INSTANCE_ID,
  MANIFEST_DIGEST,
  RECOVERY_EPOCH,
} from "./hub-server-data.ts";
import {
  sendRequest,
  signedRequest,
  verifyHubReply,
} from "./hub-server-wire.ts";

export const credentialId = "test-integration";
/** A second enrolled connector holding the same key and grant. */
export const otherCredentialId = "other-integration";
const localhost = { hostname: "127.0.0.1", port: 0 };
export const grant: IntegrationIntakeGrant = {
  hostId: "connector",
  revision: 1,
  expiresAtMs: CLOCK_MS + 60_000,
  sourceBindings: [
    {
      sourceInstanceId: "tracker",
      scope: "engineering",
      factFamilies: ["tracker"],
      trackerFactFamilies: ["issue-state", "links", "assignee", "labels"],
    },
    {
      sourceInstanceId: "forge",
      scope: "owner/repository",
      repositoryId: "repository",
      aliases: ["owner/old-name"],
      factFamilies: ["forge", "ci"],
      ciProviders: ["github-actions"],
    },
    {
      sourceInstanceId: "forge",
      scope: "owner/other",
      repositoryId: "other",
      factFamilies: ["forge"],
    },
  ],
};

type TrackerBatch = {
  kind: "tracker.observed";
  observations: TrackerObservation[];
};
type ForgeBatch = { kind: "forge.observed"; observations: ForgeObservation[] };
type CiBatch = { kind: "ci.observed"; observations: CiObservation[] };
type Batch = TrackerBatch | ForgeBatch | CiBatch;

export const tracker: TrackerObservation = {
  sourceInstanceId: "tracker",
  itemId: "item",
  sourceRevision: 4,
  observedAtMs: CLOCK_MS,
  state: "open",
};

export const forge: ForgeObservation = {
  sourceInstanceId: "forge",
  repo: "owner/repository",
  prNumber: 7,
  sourceRevision: 1,
  observedAtMs: CLOCK_MS,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  mergeableState: "unknown",
  unresolvedThreadCount: 0,
};

export const ci: CiObservation = {
  sourceInstanceId: forge.sourceInstanceId,
  repo: forge.repo,
  provider: "github-actions",
  runId: "run",
  runAttempt: 1,
  headSha: forge.headSha,
  checkName: "verify",
  status: "running",
  sourceRevision: 9,
  observedAtMs: CLOCK_MS,
};

interface IntakeFixture {
  readonly db: ReturnType<typeof fixture>["db"];
  readonly post: (
    path: string,
    body: string,
    caller?: string,
  ) => Promise<ResponseMessage>;
  readonly report: (batch: Batch, caller?: string) => Promise<ResponseMessage>;
}

type ResponseMessage = { status: number; body: string };

export async function withIntake(
  run: (fixture: IntakeFixture) => Promise<void>,
  readGrant: SourceIntakeOptions["readGrant"] = () => grant,
  now: () => number = () => CLOCK_MS,
  onDefect?: (event: { readonly cause: unknown }) => void,
) {
  using f = fixture();
  const instance = {
    instanceId: INSTANCE_ID,
    generation: 1,
    manifestDigest: MANIFEST_DIGEST,
  };
  f.db
    .query("UPDATE instance_root SET instance_id=?, manifest_digest=?")
    .run(instance.instanceId, instance.manifestDigest);
  // A new Hub knows no source yet: the first report of each adds its partition.
  f.db.exec("DELETE FROM partition_head WHERE p NOT IN ('directory','work')");
  using anchor = openLocalRecoveryAnchor(join(f.dir, "anchor.sqlite"), {
    instanceId: INSTANCE_ID,
    partitions: ["directory", "work"],
  });
  const fence = await anchor.readCoordinator(INSTANCE_ID);
  if (!fence.ok) throw new Error(fence.code);
  const recovered = await recoverHubStorage(
    { databasePath: f.config.databasePath, instance },
    {
      log: anchor,
      coordinator: anchor,
      expectedFence: fence.value,
      reason: "reconcile",
      now,
    },
  );
  if (!recovered.ok) throw new Error(recovered.code);
  using storage = recovered.value;
  const connector = generateKeyPairSync("ed25519");
  const hubKey = generateKeyPairSync("ed25519");
  const nonces = new Set<string>();
  const unexpected: Record<string, () => never> = {};
  for (const name of Object.keys(host.routes)) {
    if (name === "work.claim" || name.startsWith("effect."))
      unexpected[name] = () => {
        throw new Error(`dispatched ${name} with an integration credential`);
      };
  }
  const started = await startHub({
    instanceId: INSTANCE_ID,
    recoveryEpoch: RECOVERY_EPOCH,
    listeners: { host: localhost, webhooks: localhost, feed: localhost },
    startup: {
      expectedManifestDigest: MANIFEST_DIGEST,
      expectedPackageDigest: MANIFEST_DIGEST,
      packageDigest: MANIFEST_DIGEST,
      schemaVersion: HUB_SCHEMA_VERSION,
      recovery: {
        local: EMPTY_RECOVERY_CHECKPOINT,
        anchor: EMPTY_RECOVERY_CHECKPOINT,
        recoveryEpoch: RECOVERY_EPOCH,
        quarantineEndsAtMs: null,
      },
    },
    signingKey: hubKey.privateKey,
    now,
    ...(onDefect === undefined ? {} : { onDefect }),
    auth: {
      credential: ({ credentialId: caller }) =>
        caller === credentialId || caller === otherCredentialId
          ? {
              instanceId: INSTANCE_ID,
              incarnation: INCARNATION,
              audience: "integration",
              publicKey: connector.publicKey,
            }
          : undefined,
      recordNonce: ({ nonce }) => {
        if (nonces.has(nonce)) return "reused";
        nonces.add(nonce);
        return "recorded";
      },
    },
    handlers: {
      host: {
        ...unexpected,
        ...createSourceIntakeHandlers({ storage, readGrant, now }),
      },
    },
  });
  if (!started.ok) throw new Error(started.failure.reason);
  const hub = started.value;
  let sequence = 0;
  async function post(path: string, body: string, caller = credentialId) {
    const signed = signedRequest(connector.privateKey, path, body, {
      credentialId: caller,
    });
    const reply = await sendRequest(hub.listeners.host, signed.message);
    verifyHubReply(
      reply,
      hubKey.publicKey,
      signed.nonce,
      reply.status === 200 ? "intake.accepted" : "error",
    );
    return { status: reply.status, body: reply.bytes.toString("utf8") };
  }
  async function report({ kind, observations }: Batch, caller?: string) {
    const id = `page-${++sequence}`;
    const request = writeRequest(
      integration,
      kind,
      { kind, v: 1, id, payload: { idempotencyKey: id, observations } },
      { versions: [1] },
    );
    if (!request.ok) throw new Error(request.reason);
    const reply = await post(request.wire.path, request.wire.body, caller);
    const decoded = readReply(integration, kind, reply.body);
    if (!decoded.ok) throw new Error(decoded.reason);
    expect(decoded.message).toMatchObject({ replyTo: id });
    return reply;
  }
  try {
    await run({ db: f.db, post, report });
  } finally {
    expect(await hub.stop()).toEqual({ ok: true, value: undefined });
  }
}

export function accepted(
  reply: ResponseMessage,
): IntakeAcceptedReply["payload"] {
  expect(reply.status, reply.body).toBe(200);
  const value: unknown = JSON.parse(reply.body);
  if (!isIntakeAcceptedReply(value)) throw new Error("invalid intake reply");
  return value.payload;
}

export function refused(reply: ResponseMessage, status: number, code: string) {
  expect(reply.status, reply.body).toBe(status);
  expect(JSON.parse(reply.body)).toMatchObject({
    kind: "error",
    payload: { code },
  });
}
