// Scope: the rows of a rolling upgrade as the Hub reads and writes them. Each
// lies in the directory partition. A Hub that never started a rollout has no
// `rollout_state` row, and then nothing here changes what it does.
import {
  type ReleaseManifest,
  type Revocation,
  type RunningSet,
  SIGNED_MANIFEST,
  SIGNED_REVOCATION,
  SIGNED_TRANSITION,
  type Transition,
} from "@jig/protocol/rolling-upgrade";
import type { InstalledPackages } from "@jig/protocol/rolling-upgrade-host";
import { sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import { HUB_SCHEMA_VERSION } from "./version.ts";

export interface RolloutState {
  readonly generation: number;
  readonly state: "idle" | "active" | "paused" | "halted";
  readonly transitionId: string | null;
  /** Why it was paused, halted or resumed. */
  readonly because: string | null;
  /** The package this Hub runs, as the rollout last recorded it. */
  readonly hubDigest: string;
  readonly approvedBy: string | null;
  readonly approvedUntilMs: number | null;
  readonly maxUnavailable: number;
  readonly revocationsCheckedMs: number | null;
  /** When that check gets too old for work on tested combinations to go on. */
  readonly revocationsDueMs: number | null;
  readonly revocationFloor: number;
}

const maybeInteger = (value: bigint | null, field: string) =>
  value === null ? null : storedInteger(value, field);

export function readState(db: Queries): RolloutState | undefined {
  const row = first<{
    generation: bigint;
    state: RolloutState["state"];
    transition_id: string | null;
    because: string | null;
    hub_digest: string;
    approved_by: string | null;
    approved_until_ms: bigint | null;
    max_unavailable: bigint;
    revocations_checked_ms: bigint | null;
    revocations_due_ms: bigint | null;
    revocation_floor: bigint;
  }>(db, sql`SELECT * FROM rollout_state WHERE p='directory'`);
  return (
    row && {
      generation: storedInteger(row.generation, "rollout generation"),
      state: row.state,
      transitionId: row.transition_id,
      because: row.because,
      hubDigest: row.hub_digest,
      approvedBy: row.approved_by,
      approvedUntilMs: maybeInteger(row.approved_until_ms, "rollout approval"),
      maxUnavailable: storedInteger(row.max_unavailable, "rollout limit", 1),
      revocationsCheckedMs: maybeInteger(
        row.revocations_checked_ms,
        "revocation check",
      ),
      revocationsDueMs: maybeInteger(
        row.revocations_due_ms,
        "revocation bound",
      ),
      revocationFloor: storedInteger(row.revocation_floor, "revocation floor"),
    }
  );
}

export function writeState(db: Queries, state: RolloutState) {
  db.run(sql`INSERT INTO rollout_state(p,singleton,generation,state,transition_id,because,hub_digest,
      approved_by,approved_until_ms,max_unavailable,revocations_checked_ms,revocations_due_ms,revocation_floor)
    VALUES ('directory',1,${state.generation},${state.state},${state.transitionId},${state.because},
      ${state.hubDigest},${state.approvedBy},${state.approvedUntilMs},${state.maxUnavailable},
      ${state.revocationsCheckedMs},${state.revocationsDueMs},${state.revocationFloor})
    ON CONFLICT(p,singleton) DO UPDATE SET generation=excluded.generation,state=excluded.state,
      transition_id=excluded.transition_id,because=excluded.because,hub_digest=excluded.hub_digest,
      approved_by=excluded.approved_by,approved_until_ms=excluded.approved_until_ms,
      max_unavailable=excluded.max_unavailable,revocations_checked_ms=excluded.revocations_checked_ms,
      revocations_due_ms=excluded.revocations_due_ms,revocation_floor=excluded.revocation_floor`);
}

export interface Audit {
  readonly action: string;
  readonly actor: string;
  readonly result: string;
  readonly evidence: Readonly<Record<string, unknown>>;
}

/** One entry for each decision, under the identity of its log entry. */
export function recordAudit(
  db: Queries,
  opId: string,
  nowMs: number,
  { action, actor, result, evidence }: Audit,
) {
  db.run(sql`INSERT INTO rollout_audit(p,op_id,action,actor,result,evidence,recorded_ms)
    VALUES ('directory',${opId},${action},${actor},${result},${canonicalJson(evidence)},${nowMs})`);
}

export const readAudit = (db: Queries, limit: number) =>
  db
    .all<{
      action: string;
      actor: string;
      result: string;
      evidence: string;
      recorded_ms: bigint;
    }>(
      sql`SELECT action,actor,result,evidence,recorded_ms FROM rollout_audit WHERE p='directory'
        ORDER BY recorded_ms DESC,rowid DESC LIMIT ${limit}`,
    )
    .map(({ recorded_ms, evidence, ...entry }) => ({
      ...entry,
      evidence: parseStoredJson(evidence),
      recordedAtMs: storedInteger(recorded_ms, "rollout audit time"),
    }));

/** Whether the operator announced that these hosts leave nobody to serve. */
export const announcedPause = (db: Queries, reservationId: string): boolean =>
  first(
    db,
    sql`SELECT 1 FROM rollout_audit WHERE p='directory' AND action='reserve'
      AND json_extract(evidence,'$.reservationId')=${reservationId}
      AND json_extract(evidence,'$.announcedPause')=1 LIMIT 1`,
  ) !== undefined;

function damaged(what: string): never {
  throw new HubStorageError("invalid-database", `invalid stored ${what}`);
}

export function readTransition(
  db: Queries,
  transitionId: string | null,
): Transition | undefined {
  if (transitionId === null) return undefined;
  const row = first<{ body: string }>(
    db,
    sql`SELECT body FROM rollout_transition WHERE p='directory' AND transition_id=${transitionId}`,
  );
  if (!row) return undefined;
  const read = SIGNED_TRANSITION(parseStoredJson(row.body), "transition");
  return read.ok ? read.value.transition : damaged("transition");
}

export function readManifest(
  db: Queries,
  digest: string,
): ReleaseManifest | undefined {
  const row = first<{ body: string }>(
    db,
    sql`SELECT body FROM rollout_manifest WHERE p='directory' AND digest=${digest}`,
  );
  if (!row) return undefined;
  const read = SIGNED_MANIFEST(parseStoredJson(row.body), "manifest");
  return read.ok ? read.value.manifest : damaged("release manifest");
}

/** The releases that list this package, each by the digest of its manifest. */
export const releasesOf = (db: Queries, digest: string): readonly string[] =>
  db
    .all<{ digest: string }>(
      sql`SELECT digest FROM rollout_manifest WHERE p='directory'`,
    )
    .map((row) => row.digest)
    .filter((each) =>
      readManifest(db, each)?.components.some((c) => c.digest === digest),
    );

export const readRevocations = (db: Queries): readonly Revocation[] =>
  db
    .all<{ body: string }>(
      sql`SELECT body FROM rollout_revocation WHERE p='directory' ORDER BY sequence,revocation_id`,
    )
    .map(({ body }) => {
      const read = SIGNED_REVOCATION(parseStoredJson(body), "revocation");
      return read.ok ? read.value.revocation : damaged("revocation");
    });

export interface Inventory {
  readonly hostId: string;
  readonly boot: string;
  readonly installed: InstalledPackages;
  readonly reportedAtMs: number;
}

interface StoredInventory {
  readonly host_id: string;
  readonly boot: string;
  readonly packages: string;
  readonly reported_ms: bigint;
}

const inventoryOf = (row: StoredInventory): Inventory => ({
  hostId: row.host_id,
  boot: row.boot,
  installed: parseStoredJson(row.packages) as InstalledPackages,
  reportedAtMs: storedInteger(row.reported_ms, "package report time"),
});

/** What this process of the host reported. An earlier process may have run
 * other packages, so its report says nothing about this one. */
export function readInventory(
  db: Queries,
  { hostId, boot }: { readonly hostId: string; readonly boot: string },
): Inventory | undefined {
  const row = first<StoredInventory>(
    db,
    sql`SELECT host_id,boot,packages,reported_ms FROM rollout_inventory
      WHERE p='directory' AND host_id=${hostId} AND boot=${boot}`,
  );
  return row && inventoryOf(row);
}

/** What the host last reported, whichever process said it. */
export function lastReported(
  db: Queries,
  hostId: string,
): InstalledPackages | undefined {
  const row = first<{ packages: string }>(
    db,
    sql`SELECT packages FROM rollout_inventory WHERE p='directory' AND host_id=${hostId}`,
  );
  return row && (parseStoredJson(row.packages) as InstalledPackages);
}

/** The exchange that `host.hello` version 2 speaks. Only it reports packages. */
const HOST_EXCHANGE = 2;

export const runningSet = (
  { platform, dispatcher, harness, plugins, integration }: InstalledPackages,
  hub: string,
): RunningSet => ({
  hub,
  platform,
  dispatcher,
  harness,
  plugins,
  ...(integration === undefined ? {} : { integration }),
  exchangeVersion: HOST_EXCHANGE,
  schemaVersion: HUB_SCHEMA_VERSION,
});

export interface Switch {
  readonly reservationId: string;
  readonly hostId: string;
  readonly generation: number;
  readonly transitionId: string;
  readonly fromStep: string;
  readonly toStep: string;
  readonly status:
    | "reserved"
    | "permitted"
    | "switched"
    | "unchanged"
    | "released";
  readonly boot: string;
  readonly permissionId: string | null;
  readonly expiresAtMs: number;
  readonly settledAtMs: number | null;
}

interface StoredSwitch {
  readonly reservation_id: string;
  readonly host_id: string;
  readonly generation: bigint;
  readonly transition_id: string;
  readonly from_step: string;
  readonly to_step: string;
  readonly status: Switch["status"];
  readonly boot: string;
  readonly permission_id: string | null;
  readonly expires_ms: bigint;
  readonly settled_ms: bigint | null;
}

const switchOf = (row: StoredSwitch): Switch => ({
  reservationId: row.reservation_id,
  hostId: row.host_id,
  generation: storedInteger(row.generation, "switch generation"),
  transitionId: row.transition_id,
  fromStep: row.from_step,
  toStep: row.to_step,
  status: row.status,
  boot: row.boot,
  permissionId: row.permission_id,
  expiresAtMs: storedInteger(row.expires_ms, "switch expiry"),
  settledAtMs: maybeInteger(row.settled_ms, "switch settlement"),
});

/** The switches of a generation, or every one that nobody settled yet. */
export const readSwitches = (
  db: Queries,
  which: "open" | { readonly generation: number },
): readonly Switch[] =>
  db
    .all<StoredSwitch>(
      sql`SELECT * FROM rollout_switch WHERE p='directory' AND
        ${which === "open" ? sql`settled_ms IS NULL` : sql`generation=${which.generation}`}
        ORDER BY reservation_id,host_id`,
    )
    .map(switchOf);

/** Whether a host is taken by this switch. A reservation that ran out before
 * its host asked for permission holds nothing. A permission that ran out may
 * have been used, so it holds the host until somebody knows. */
export const holdsHost = (
  { status, expiresAtMs }: Switch,
  nowMs: number,
): boolean =>
  status === "permitted" || (status === "reserved" && expiresAtMs > nowMs);

export function insertSwitch(db: Queries, row: Switch) {
  db.run(sql`INSERT INTO rollout_switch(p,reservation_id,host_id,generation,transition_id,from_step,to_step,
      status,boot,permission_id,expires_ms,settled_ms)
    VALUES ('directory',${row.reservationId},${row.hostId},${row.generation},${row.transitionId},
      ${row.fromStep},${row.toStep},${row.status},${row.boot},${row.permissionId},${row.expiresAtMs},
      ${row.settledAtMs})`);
}

export function settleSwitch(
  db: Queries,
  { reservationId, hostId }: Switch,
  status: "switched" | "unchanged" | "released",
  nowMs: number,
) {
  db.run(sql`UPDATE rollout_switch SET status=${status},settled_ms=${nowMs}
    WHERE p='directory' AND reservation_id=${reservationId} AND host_id=${hostId}`);
}

export interface Handover {
  readonly handoverId: string;
  readonly generation: number;
  readonly transitionId: string;
  readonly toStep: string;
  readonly sourceDigest: string;
  readonly targetDigest: string;
  readonly preparedAtMs: number;
  readonly expiresAtMs: number;
}

/** The handover that holds up everything else. One that ran out holds nothing,
 * but a Hub that still starts with its package must wait out the quarantine. */
export function pendingHandover(
  db: Queries,
  nowMs: number,
): Handover | undefined {
  const handover = readHandover(db);
  return handover && handover.expiresAtMs > nowMs ? handover : undefined;
}

/** The handover that was prepared and is not settled. */
export function readHandover(db: Queries): Handover | undefined {
  const row = first<{
    handover_id: string;
    generation: bigint;
    transition_id: string;
    to_step: string;
    source_digest: string;
    target_digest: string;
    prepared_ms: bigint;
    expires_ms: bigint;
  }>(
    db,
    sql`SELECT * FROM rollout_handover WHERE p='directory' AND settled_ms IS NULL`,
  );
  return (
    row && {
      handoverId: row.handover_id,
      generation: storedInteger(row.generation, "handover generation"),
      transitionId: row.transition_id,
      toStep: row.to_step,
      sourceDigest: row.source_digest,
      targetDigest: row.target_digest,
      preparedAtMs: storedInteger(row.prepared_ms, "handover time"),
      expiresAtMs: storedInteger(row.expires_ms, "handover expiry"),
    }
  );
}

export function insertHandover(db: Queries, row: Handover) {
  db.run(sql`INSERT INTO rollout_handover(p,handover_id,generation,transition_id,to_step,source_digest,
      target_digest,status,prepared_ms,expires_ms,settled_ms)
    VALUES ('directory',${row.handoverId},${row.generation},${row.transitionId},${row.toStep},
      ${row.sourceDigest},${row.targetDigest},'prepared',${row.preparedAtMs},${row.expiresAtMs},NULL)`);
}

export function settleHandover(
  db: Queries,
  { handoverId }: Handover,
  status: "completed" | "aborted",
  nowMs: number,
) {
  db.run(sql`UPDATE rollout_handover SET status=${status},settled_ms=${nowMs}
    WHERE p='directory' AND handover_id=${handoverId}`);
}
