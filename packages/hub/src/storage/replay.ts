import { sql } from "drizzle-orm/sql";
import { digestBytes } from "../recovery-log/integrity.ts";
import type { RecoveryResult } from "../recovery-log/port.ts";
import {
  first,
  HubStorageError,
  identifier,
  type Queries,
  refuse,
  type StorageRefusal,
} from "./connection.ts";
import { combinationProblem } from "./rollout-gate.ts";
import {
  canonicalJson,
  type CheckedHost,
  hostGrantMatches,
  parseStoredJson,
  quarantined,
} from "./records.ts";

export interface KeyedRequest {
  /** Stable envelope identity. A request without an explicit key uses this ID. */
  readonly id: string;
  readonly idempotencyKey?: string;
}

export interface ReplayIdentity {
  readonly caller: string;
  readonly operation: string;
  readonly key: string;
  /** A viewer's envelope ID is not a retry identity, so its replay rows have none. */
  readonly messageId: string | null;
  readonly payloadDigest: string;
  readonly receivedAtMs: number;
}

export function conflict<Code extends Exclude<StorageRefusal, "busy">>(
  code: Code,
) {
  return { ok: false, code, status: 409 } as const;
}

export const grantStale = {
  ok: false,
  code: "grant-stale",
  status: 403,
} as const;

/** The Hub could not sign now. The log did not refuse, so the next try may. */
export const signingBusy = { ok: false, code: "busy" } as const;

/** What a signature under the fence comes to. */
export type Signed<T> =
  | RecoveryResult<T>
  | typeof grantStale
  | typeof signingBusy;

export function replayIdentity(
  caller: string,
  operation: string,
  request: KeyedRequest,
  payload: unknown,
  receivedAtMs: number,
): ReplayIdentity {
  return {
    caller: identifier(caller),
    operation,
    key: identifier(request.idempotencyKey ?? request.id),
    messageId: identifier(request.id),
    payloadDigest: digestBytes(
      new TextEncoder().encode(canonicalJson(payload)),
    ),
    receivedAtMs,
  };
}

export function checkReplay(
  db: Queries,
  identity: ReplayIdentity,
  partition: string,
) {
  const { caller, operation, key, messageId, payloadDigest } = identity;
  const [record, collision] = db.all<{
    retry_key: string;
    payload_digest: string;
    p: string;
    outcome: string;
  }>(sql`
    SELECT retry_key,payload_digest,p,outcome FROM replay WHERE caller=${caller} AND operation=${operation}
      AND (retry_key=${key} OR message_id=${messageId})`);
  if (!record) return { kind: "new" } as const;
  if (
    collision ||
    record.retry_key !== key ||
    record.payload_digest !== payloadDigest ||
    record.p !== partition
  )
    return { kind: "conflict" } as const;
  const outcome = parseStoredJson(record.outcome);
  if (outcome === undefined || canonicalJson(outcome) !== record.outcome)
    throw new HubStorageError(
      "invalid-database",
      "invalid stored replay outcome",
    );
  return { kind: "prior", outcome } as const;
}

export function saveReplay(
  db: Queries,
  identity: ReplayIdentity,
  partition: string,
  opId: string,
  outcome: unknown,
) {
  const { caller, operation, key, messageId, payloadDigest, receivedAtMs } =
    identity;
  const body = canonicalJson(outcome);
  db.run(sql`INSERT INTO replay(caller,operation,retry_key,p,payload_digest,op_id,outcome,retain_until,message_id,received_ms)
    VALUES (${caller},${operation},${key},${partition},${payloadDigest},${opId},${body},NULL,${messageId},${receivedAtMs})`);
}

export function instanceGenerationMatches(
  db: Queries,
  authorityGeneration: number,
): boolean {
  return !!first(
    db,
    sql`SELECT 1 FROM instance_root WHERE singleton=1 AND generation=${authorityGeneration}`,
  );
}

export function checkedGenerationAndGrant(
  db: Queries,
  input: CheckedHost & { readonly authorityGeneration: number },
) {
  return (
    instanceGenerationMatches(db, input.authorityGeneration) &&
    hostGrantMatches(db, "work", input)
  );
}

/** What stops this host from taking work (`start`) or from writing for work it
 * has (`continue`). */
export function workAdmissionRefusal(
  db: Queries,
  input: CheckedHost & { readonly authorityGeneration: number },
  act: "start" | "continue",
) {
  if (!checkedGenerationAndGrant(db, input)) return grantStale;
  if (quarantined(db, input.nowMs)) return refuse("quarantine-active");
  if (combinationProblem(db, input, act)) return refuse("combination-refused");
  return undefined;
}

export function checkWorkReplay(
  db: Queries,
  input: CheckedHost & { readonly authorityGeneration: number },
  identity: ReplayIdentity,
  act: "start" | "continue",
) {
  const refusal = workAdmissionRefusal(db, input, act);
  if (refusal) return refusal;
  const replay = checkReplay(db, identity, "work");
  if (replay.kind === "conflict") return conflict("key-reused");
  return { ok: true, replay } as const;
}
