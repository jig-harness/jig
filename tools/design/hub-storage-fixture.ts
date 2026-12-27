import { expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StoredEnrollment } from "../../packages/hub/src/storage/enrollment-records.ts";
import { migrateHub } from "../../packages/hub/src/storage/schema.ts";
import {
  type ExclusiveTarget,
  type HubStorage,
  repoPartition,
  type SourcePosition,
  trackerPartition,
  type WorkClaim,
} from "../../packages/hub/src/storage/index.ts";

export const instance = {
  instanceId: "sample",
  generation: 1,
  manifestDigest: "manifest",
};

/** Whether these tests run on PostgreSQL. A test that is about the SQLite file
 * itself is left out there. */
export const onPostgres =
  process.env.JIG_HUB_STORAGE_TEST_ENGINE === "postgres";
const postgres = onPostgres
  ? await import("../packages/hub-postgres-engine.ts")
  : undefined;

function emptyDatabase(databasePath: string): Database {
  if (postgres) return postgres.postgresDatabase(databasePath);
  const db = new Database(databasePath, { create: true });
  migrateHub(db);
  return db;
}

/** Another connection to a Hub's database, or to a copy of one. */
export function databaseAt(
  databasePath: string,
  options: {
    readonly readonly?: boolean;
    readonly readwrite?: boolean;
    readonly safeIntegers?: boolean;
  } = { readwrite: true },
): Database {
  return postgres
    ? postgres.reopened(databasePath, options.safeIntegers)
    : new Database(databasePath, options);
}

export function fixture(scratchRoot = tmpdir()) {
  const dir = mkdtempSync(join(scratchRoot, "jig-hub-storage-"));
  const config = { databasePath: join(dir, "hub.sqlite"), instance };
  const db = emptyDatabase(config.databasePath);
  // A deadline long past: this Hub's first six minutes are over. Zero would
  // start them at the next recovery.
  db.exec(`
    INSERT INTO instance_root VALUES (1,'sample',1,'manifest',1);
    INSERT INTO partition_head VALUES ('directory','directory',0,NULL,NULL),
      ('work','work',0,NULL,NULL),
      ('host:runner','host',0,NULL,NULL),('tracker:tracker','tracker',0,NULL,NULL)`);
  db.query("INSERT INTO partition_head VALUES (?, 'repo', 0, NULL, NULL)").run(
    repoPartition("forge", "repository"),
  );
  return {
    config,
    db,
    dir,
    [Symbol.dispose]() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const observation = {
  sourceInstanceId: "tracker",
  itemId: "item",
  sourceRevision: 1,
  observedAtMs: 100,
  state: "open",
} as const;

export const trusted = { trust: "trusted", coverage: "complete" } as const;

export const accepted = { ok: true, changed: true } as const;
export const unchanged = { ok: true, changed: false } as const;
export const host = {
  hostId: "runner",
  boot: "boot",
  grantRevision: 1,
  nowMs: 200,
};
export const grant = {
  subject: host.hostId,
  revision: host.grantRevision,
  incarnation: host.boot,
  enabled: true,
  expiresAtMs: 10_000,
  scopeDigest: "scope",
  scope: ["target"],
  destinations: ["work", "host:runner"],
  actor: "admin",
  recordedAtMs: 100,
};
/** Seed the enrollment for a fixture that exercises the raw grant adapter. */
export function ownerEnrollment(
  db: Database,
  { subject, incarnation, revision, expiresAtMs }: typeof grant,
  repository = "repository",
) {
  const enrollment: StoredEnrollment = {
    version: 1,
    hostId: subject,
    generation: 1,
    credentialId: subject,
    credentialHash: "fixture",
    keyFingerprint: "fixture",
    boot: incarnation,
    role: "dispatcher",
    hostKind: "shared",
    ownerEligible: true,
    totalSlots: 1,
    label: subject,
    scope: { repositories: [repository], queues: [] },
    grantRevision: revision,
    grantExpiresAtMs: expiresAtMs,
    status: "active",
  };
  db.run(
    `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('directory','enrollment',?,?,'1',100,?)`,
    [subject, revision, JSON.stringify(enrollment)],
  );
}

export const branch = {
  kind: "branch",
  sourceInstanceId: "forge",
  repositoryId: "repository",
  ref: "refs/heads/topic",
} as const;
export const assignment = {
  kind: "tracker-assignment",
  sourceInstanceId: "tracker",
  workspaceId: "workspace",
  itemId: "item",
} as const;

export function propagate(store: HubStorage, destination: string) {
  const input = {
    subject: grant.subject,
    revision: grant.revision,
    destination,
  };
  expect(store.applyDirectoryGrant(input)).toEqual(accepted);
  expect(store.confirmDirectoryGrant(input, 110)).toEqual(accepted);
}

export function sourcePosition(store: HubStorage): SourcePosition {
  expect(
    store.recordSourceObservation({ ...trusted, kind: "tracker", observation }),
  ).toEqual(accepted);
  const position = store.nextSourceInvalidation(
    trackerPartition(observation.sourceInstanceId),
  );
  if (!position)
    throw new TypeError("expected the recorded source invalidation");
  expect(store.applySourceInvalidation(position)).toEqual(accepted);
  expect(store.confirmSourceInvalidation(position, 110)).toEqual(accepted);
  return position;
}

export function offer(
  store: HubStorage,
  id: string,
  position: SourcePosition,
  target: ExclusiveTarget,
) {
  return store.recordWorkOffer({
    ...host,
    workId: id,
    offerId: id,
    target: id,
    evaluation: 1,
    evidenceRevision: 1,
    remaining: 1,
    expiresAtMs: 500,
    targets: [target],
    inputs: [position],
  });
}

export function claimInput(id: string): WorkClaim {
  return { ...host, offerId: id, leaseId: `lease-${id}`, expiresAtMs: 400 };
}
