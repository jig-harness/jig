// Scope: what the intake tests share: a provisioned SQLite storage, verified
// source bindings, the Hub's listeners on loopback with the intake's verifier
// and handlers, and deliveries signed with made-up secrets.
import type { Database } from "bun:sqlite";
import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import {
  BRANCH,
  seededStore,
  START_MS,
  unmanagedRecordText,
} from "../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import type { RegistryLocation } from "../../packages/hub/src/core/source-bindings/registry-location.ts";
import { isRefusal } from "../../packages/hub/src/core/source-bindings/refusals.ts";
import { createSourceBindings } from "../../packages/hub/src/core/source-bindings/service.ts";
import {
  registryPath,
  type SourceSubject,
} from "../../packages/hub/src/core/source-bindings/subjects.ts";
import {
  createBindingScope,
  createWebhookHandlers,
  createWebhookVerifier,
  type DrainStorage,
  type IntakeDefect,
  notifyWork,
  type WebhookStorage,
} from "../../packages/hub/src/intake/index.ts";
import { HUB_SCHEMA_VERSION, startHub } from "../../packages/hub/src/server.ts";
import type {
  HubHandlers,
  HubOptions,
  WebhookRefusal,
} from "../../packages/hub/src/server/types.ts";
import { object } from "../../packages/hub/src/server/wire.ts";
import {
  type HubStorage,
  openHubStorage,
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { fixture } from "../design/hub-storage-fixture.ts";
import {
  CLOCK_MS,
  HubFixtureError,
  INSTANCE_ID,
  MANIFEST_DIGEST,
  ORIGIN,
  RECOVERY_EPOCH,
} from "./hub-server-data.ts";
import { sendRequest, type WireReply } from "./hub-server-wire.ts";

export const FORGE = "forge-1";
export const WORKSPACE = "workspace-1";
export const TEAM = "team-1";
export const OWNER_ID = 2001;
/** Bound to this Hub. */
export const REPO_ID = 1001;
/** Bound to another Hub instance. */
export const FOREIGN_REPO_ID = 1002;

export const REPO_PARTITION = repoPartition(FORGE, String(REPO_ID));
export const ISSUE_PARTITION = trackerPartition(FORGE);
export const LINEAR_PARTITION = trackerPartition(WORKSPACE);

export const repositorySubject = (
  repoId: number,
  forgeId = FORGE,
): SourceSubject => ({
  kind: "repository",
  forgeId,
  ownerId: String(OWNER_ID),
  repoId: String(repoId),
});
export const TEAM_SUBJECT: SourceSubject = {
  kind: "tracker",
  trackerInstanceId: WORKSPACE,
  trackerNamespace: TEAM,
};

const LOCATION: RegistryLocation = {
  forgeId: FORGE,
  owner: "example-owner",
  ownerId: String(OWNER_ID),
  repository: ".jig-hub-authority",
  branch: BRANCH,
  trackerInstanceIds: [WORKSPACE],
  provenance: "operator-config",
};

export const SECRETS = {
  github: ["example-forge-secret", "example-forge-secret-before"],
  linear: ["example-tracker-secret"],
} as const;

function addPartitions(db: Database): void {
  const add = db.query(
    "INSERT INTO partition_head VALUES (?, ?, 0, NULL, NULL)",
  );
  for (const repoId of [REPO_ID, FOREIGN_REPO_ID])
    add.run(repoPartition(FORGE, String(repoId)), "repo");
  for (const partition of [ISSUE_PARTITION, LINEAR_PARTITION])
    add.run(partition, "tracker");
}

/** Real bindings over an in-memory registry: one repository and one team are
 * pinned to this Hub, the foreign repository to another. */
/** Writes an explicit unmanaged record for a tracker namespace before it is activated. */
export async function seedTrackerUnmanaged(
  registry: {
    readRef(branch: string): Promise<string | null>;
    writeCommit(input: {
      parent: string | null;
      files: Record<string, string>;
      message: string;
      timeMs: number;
    }): Promise<string>;
    updateRef(
      branch: string,
      next: string,
      expected: string | null,
    ): Promise<"updated" | "conflict">;
  },
  trackerInstanceId: string,
  trackerNamespace: string,
): Promise<void> {
  const path = await registryPath({
    kind: "tracker",
    trackerInstanceId,
    trackerNamespace,
  });
  const head = await registry.readRef(BRANCH);
  const commit = await registry.writeCommit({
    parent: head,
    files: { [path]: unmanagedRecordText() },
    message: "owner edit",
    timeMs: START_MS,
  });
  if ((await registry.updateRef(BRANCH, commit, head)) !== "updated")
    throw new HubFixtureError("seeding a tracker record lost an update");
}

export async function openBindings(forgeId = FORGE) {
  const registry = await seededStore({
    "README.md": "Source bindings.\n",
    [await registryPath(TEAM_SUBJECT)]: unmanagedRecordText(),
  });
  const bindings = createSourceBindings({
    store: registry,
    location: { ...LOCATION, forgeId },
    nowMs: () => CLOCK_MS,
  });
  const pin = async (subject: SourceSubject, instanceId: string) => {
    const bound = await bindings.activate(subject, {
      instanceId,
      unresolvedSends: 0,
    });
    if (isRefusal(bound)) throw new HubFixtureError(bound.reason);
  };
  await pin(repositorySubject(REPO_ID, forgeId), INSTANCE_ID);
  await pin(repositorySubject(FOREIGN_REPO_ID, forgeId), "other-hub");
  await pin(TEAM_SUBJECT, INSTANCE_ID);
  return {
    registry,
    bindings,
    scope: createBindingScope({
      registries: [bindings],
      instanceId: INSTANCE_ID,
    }),
  };
}

/** A migrated database with the partitions of the sources under test. */
export function openIntakeStorage(scratchRoot?: string) {
  const provisioned = fixture(scratchRoot);
  addPartitions(provisioned.db);
  const storage = openHubStorage(provisioned.config);
  return {
    config: provisioned.config,
    db: provisioned.db,
    storage,
    reopen: () => openHubStorage(provisioned.config),
    [Symbol.dispose]() {
      storage[Symbol.dispose]();
      provisioned[Symbol.dispose]();
    },
  };
}

/** Everything the intake may write, to show that a refusal wrote nothing. */
export function written(db: Database) {
  const rows = (query: string) => db.query(query).all();
  return {
    deliveries: rows(
      "SELECT p,binding,body FROM event_record WHERE family='delivery' ORDER BY p,entity",
    ),
    fences: rows("SELECT p,target,latest FROM source_fence ORDER BY p,target"),
    obligations: rows(
      "SELECT p,target,watermark,applied_ms IS NOT NULL AS applied FROM invalidation ORDER BY p,target,watermark",
    ),
    work: rows(
      "SELECT source_p,target,applied FROM work_input ORDER BY source_p,target",
    ),
    heads: rows("SELECT p,applied_seq FROM partition_head ORDER BY p"),
  };
}

const loopback = { hostname: "127.0.0.1", port: 0 };
const EMPTY_HEAD = {
  seq: 0,
  digest: `sha256:${createHash("sha256").digest("hex")}`,
};

/** Signs whatever it is asked to, for a Hub that never stops writing. */
const writingAuthority: NonNullable<HubOptions["authority"]> = {
  fence: {
    instanceId: INSTANCE_ID,
    coordinatorFenceToken: 1,
    recoveryEpoch: RECOVERY_EPOCH,
  },
  isWriting: () => true,
  ready: () => Promise.resolve(true),
  quarantine: () => ({ active: false, endsAtMs: null }),
  claimOwnerLive: () => true,
  sign: (emit) => Promise.resolve({ ok: true, value: emit() }),
  signAdmission: () => Promise.resolve({ ok: false, code: "unavailable" }),
  signReservation: () => Promise.resolve({ ok: false, code: "unavailable" }),
};

/** A started Hub whose webhooks listener runs the intake, and the calls that
 * reached a handler. */
export async function openIntake(
  options: {
    storage?: (storage: HubStorage) => WebhookStorage & DrainStorage;
    secrets?: { github?: readonly string[]; linear?: readonly string[] };
    /** The Hub waits for its disk all the time, as far as its lanes know. */
    isWriting?: boolean;
  } = {},
) {
  const opened = openIntakeStorage();
  const { registry, bindings, scope } = await openBindings();
  const defects: IntakeDefect[] = [];
  const serverDefects: unknown[] = [];
  const handled: string[] = [];
  const refusals: WebhookRefusal[] = [];
  const ignored: string[] = [];
  const nowMs = () => CLOCK_MS;
  const storage = options.storage?.(opened.storage) ?? opened.storage;
  const onDefect = (defect: IntakeDefect) => defects.push(defect);
  const intake = createWebhookHandlers({
    onIgnored: (source, event) => ignored.push(`${source}/${event}`),
    storage,
    scope,
    forgeId: FORGE,
    nowMs,
    onDefect,
  });
  const webhooks: HubHandlers["webhooks"] = Object.fromEntries(
    Object.entries(intake).map(([source, handler]) => [
      source,
      (request) => {
        handled.push(source);
        return handler(request);
      },
    ]),
  );
  const started = await startHub({
    instanceId: INSTANCE_ID,
    recoveryEpoch: RECOVERY_EPOCH,
    startup: {
      expectedManifestDigest: MANIFEST_DIGEST,
      expectedPackageDigest: "0".repeat(64),
      packageDigest: "0".repeat(64),
      schemaVersion: HUB_SCHEMA_VERSION,
      recovery: {
        local: EMPTY_HEAD,
        anchor: EMPTY_HEAD,
        recoveryEpoch: RECOVERY_EPOCH,
        quarantineEndsAtMs: null,
      },
    },
    listeners: {
      host: loopback,
      feed: loopback,
      webhooks: loopback,
      auth: loopback,
    },
    authMode: "both",
    dashboardOrigin: ORIGIN,
    signingKey: generateKeyPairSync("ed25519").privateKey,
    now: nowMs,
    ...(options.isWriting ? { authority: writingAuthority } : {}),
    handlers: { webhooks },
    auth: {
      webhook: createWebhookVerifier({
        secrets: options.secrets ?? SECRETS,
        nowMs,
      }),
    },
    onDefect: ({ cause }) => {
      serverDefects.push(cause);
    },
    onWebhookRefusal: (refusal) => refusals.push(refusal),
  });
  if (!started.ok) {
    opened[Symbol.dispose]();
    throw new HubFixtureError(started.failure.reason);
  }
  const { listeners, stop } = started.value;
  return {
    ...opened,
    registry,
    bindings,
    scope,
    defects,
    serverDefects,
    handled,
    /** Each refused webhook request the listener reported. */
    refusals,
    /** `source/event` of each signed delivery answered 2xx with nothing to read. */
    ignored,
    webhooks: listeners.webhooks,
    stop,
    drain: (partition = REPO_PARTITION) =>
      notifyWork({ storage, nowMs, onDefect }, partition),
    /** Send exact bytes and raw header lines to one webhook route. */
    send: (source: "github" | "linear", request: Delivery) =>
      sendRequest(listeners.webhooks, {
        path: `/webhooks/${source}`,
        ...request,
      }),
    async [Symbol.asyncDispose]() {
      const stopped = await stop();
      opened[Symbol.dispose]();
      if (!stopped.ok) throw new HubFixtureError(stopped.failure.reason);
    },
  };
}

export interface Delivery {
  readonly body?: string;
  readonly headers: readonly (readonly [string, string])[];
}

const hmac = (secret: string, body: string) =>
  createHmac("sha256", secret).update(body).digest("hex");

/** A forge delivery as it arrives: the body, its signature and the unsigned
 * headers a source adds. */
export function githubDelivery(
  payload: object | string,
  options: { secret?: string; deliveryId?: string; event?: string } = {},
): Delivery & { body: string } {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return {
    body,
    headers: [
      [
        "X-Hub-Signature-256",
        `sha256=${hmac(options.secret ?? SECRETS.github[0], body)}`,
      ],
      ["X-GitHub-Event", options.event ?? "pull_request"],
      ["X-GitHub-Delivery", options.deliveryId ?? "delivery-1"],
    ],
  };
}

export function linearDelivery(
  payload: object | string,
  options: { secret?: string } = {},
): Delivery & { body: string } {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return {
    body,
    headers: [
      ["Linear-Signature", hmac(options.secret ?? SECRETS.linear[0], body)],
      ["Linear-Delivery", "delivery-1"],
    ],
  };
}

export const HEAD = "a".repeat(40);
export const BASE = "b".repeat(40);

export function repository(repoId = REPO_ID) {
  return {
    id: repoId,
    name: "sample",
    full_name: "example-owner/sample",
    owner: { id: OWNER_ID, login: "example-owner" },
  };
}

export function pullEvent(overrides: Record<string, unknown> = {}) {
  return {
    action: "synchronize",
    number: 7,
    pull_request: {
      id: 70_007,
      number: 7,
      head: { sha: HEAD },
      base: { sha: BASE, ref: "main" },
      updated_at: "2026-12-16T10:00:00Z",
    },
    repository: repository(),
    ...overrides,
  };
}

export function reviewEvent(reviewId: number, action = "submitted") {
  return pullEvent({
    action,
    review: {
      id: reviewId,
      state: "approved",
      commit_id: HEAD,
      submitted_at: "2026-12-16T10:00:00Z",
    },
  });
}

export function issueEvent(overrides: Record<string, unknown> = {}) {
  return {
    action: "update",
    type: "Issue",
    organizationId: WORKSPACE,
    webhookTimestamp: CLOCK_MS,
    createdAt: "2026-12-16T10:00:00.000Z",
    data: {
      id: "issue-42",
      teamId: TEAM,
      identifier: "ENG-42",
      updatedAt: "2026-12-16T10:00:00.000Z",
    },
    ...overrides,
  };
}

export function replied(reply: WireReply) {
  const message = object(JSON.parse(reply.bytes.toString("utf8")));
  return {
    status: reply.status,
    result: message?.result ?? object(message?.payload)?.code,
  };
}
