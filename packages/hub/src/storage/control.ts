import { isJsonObject } from "@jig/protocol/bindings/cli";
import { sql } from "drizzle-orm/sql";
import { validDigest } from "../recovery-log/integrity.ts";
import {
  changed,
  type Decision,
  first,
  HubStorageError,
  identifier,
  isIdentifier,
  type Queries,
  refuse,
  readQuery,
  safeInteger,
  storedInteger,
  unchanged,
} from "./connection.ts";
import type { RecoveryEvidence } from "../recovery-log/port.ts";
import { endHeldWishes } from "./merge-wish-rows.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson, decidedNow, parseStoredJson } from "./records.ts";
import { checkReplay, saveReplay } from "./replay.ts";
import { reasonEvidence } from "./request-reason.ts";
import { asksOneMoreRound, endStoppedRounds } from "./one-more-round.ts";
import { grantRetrySlot } from "./retry.ts";
import {
  admitOneMoreRound,
  openPullOrder,
  unofferedPull,
} from "./round-requests.ts";
import {
  liftHold,
  type ReleasableHold,
  releasableHolds,
} from "./controls-in-force.ts";
import { blockingControls } from "./work.ts";

export type ViewerWorkAction = "retry" | "hold" | "release" | "stop";

const operations = {
  retry: "OP-VIEW-09",
  hold: "OP-VIEW-10",
  release: "OP-VIEW-11",
  stop: "OP-VIEW-12",
} as const satisfies Record<ViewerWorkAction, string>;

const actions = new Set<string>(Object.keys(operations));
const dispositions = new Set(["applied", "superseded", "rejected", "expired"]);

/** What a decision may read of the work a request names. */
export interface ViewerWorkState {
  readonly evidenceRevision: number;
  /** The attempt that has no terminal state yet. */
  readonly activeAttempt: number | null;
  /** The latest attempt, whether it still runs or has ended. */
  readonly newestAttempt: number | null;
  readonly held: boolean;
  readonly stopped: boolean;
  /** What a release of this work can name. */
  readonly holds: readonly ReleasableHold[];
}

export interface ViewerReplayRecord {
  readonly payloadDigest: string;
  readonly outcome: unknown;
}

export interface StoredWorkAttribution {
  readonly via: "chat";
  readonly bridgeIdentity: string;
  readonly workspaceId: string;
  readonly enterpriseId: string | null;
  readonly chatUserId: string;
  readonly forgeLogin: string;
  readonly principalId: string;
  readonly interactionId: string;
}

export interface ViewerWorkRecord {
  readonly action: ViewerWorkAction;
  readonly principalId: string;
  readonly principalKind: "human" | "service";
  /** The retry key of the request, scoped to its caller and operation. */
  readonly key: string;
  readonly payloadDigest: string;
  readonly requestId: string;
  readonly requestRevision: number;
  readonly workId: string;
  readonly repoId: string;
  readonly attempt: number | null;
  /** The request's own arguments without its idempotency key and reason. */
  readonly arguments: Readonly<Record<string, unknown>>;
  /** Free text, kept outside this database and the log, which hold its digest. */
  readonly reason: string | null;
  /** The receipt a repeat of this request returns. */
  readonly outcome: unknown;
  /** Durable bridge attribution when the request entered via chat (ADR-0022). */
  readonly attribution?: StoredWorkAttribution;
}

export interface ViewerWorkRows {
  /** The Hub clock, read after the writer was taken. */
  readonly nowMs: number;
  workState(workId: string): ViewerWorkState | undefined;
  replay(
    principalId: string,
    action: ViewerWorkAction,
    key: string,
    payloadDigest: string,
  ): ViewerReplayRecord | undefined;
  /** Apply the request's rows. Only a person can stop or release. */
  record(
    request: ViewerWorkRecord,
  ): Extract<Decision, { ok: false }> | undefined;
}

export interface ViewerWorkDecision<T> {
  readonly value: T;
  /** Keep the rows the callback recorded. Otherwise they roll back. */
  readonly keep: boolean;
}

export interface StoredViewerRequest {
  readonly requestId: string;
  readonly action: ViewerWorkAction;
  readonly workId: string;
  readonly requestRevision: number;
  readonly state:
    | "recorded"
    | "applied"
    | "superseded"
    | "rejected"
    | "expired";
  readonly repoId: string;
  readonly recordedAtMs: number;
  readonly updatedAtMs: number;
  readonly reasonDigest: string | null;
  readonly attribution?: StoredWorkAttribution;
}

function invalid(message: string): never {
  throw new HubStorageError("invalid-database", message);
}

function readState(
  tx: Queries,
  workId: string,
  nowMs: number,
): ViewerWorkState | undefined {
  const stored = first<{
    target: string;
    evidence_rev: bigint;
  }>(
    tx,
    sql`SELECT target,evidence_rev FROM work_order WHERE p='work' AND work_id=${workId}`,
  );
  const order = stored
    ? {
        target: stored.target,
        evidenceRevision: storedInteger(
          stored.evidence_rev,
          "work_order.evidence_rev",
          1,
        ),
      }
    : unofferedPull(tx, workId, nowMs);
  if (!order) return undefined;
  const newest = first<{ attempt_no: bigint }>(
    tx,
    sql`SELECT attempt_no FROM attempt WHERE p='work' AND work_id=${workId}
      ORDER BY attempt_no DESC LIMIT 1`,
  );
  const active = first<{ attempt_no: bigint }>(
    tx,
    sql`SELECT attempt_no FROM attempt WHERE p='work' AND work_id=${workId} AND terminal IS NULL`,
  );
  const numberOf = (attempt: { attempt_no: bigint } | undefined) =>
    attempt ? storedInteger(attempt.attempt_no, "attempt.attempt_no", 1) : null;
  const blocking = blockingControls(tx, workId, order.target, nowMs);
  return {
    evidenceRevision: order.evidenceRevision,
    activeAttempt: numberOf(active),
    newestAttempt: numberOf(newest),
    held: blocking.includes("hold"),
    stopped: blocking.includes("stop"),
    holds: releasableHolds(tx, workId, nowMs),
  };
}

function readReplay(
  tx: Queries,
  principalId: string,
  action: ViewerWorkAction,
  key: string,
  payloadDigest: string,
): ViewerReplayRecord | undefined {
  const operation = operations[action];
  const checked = checkReplay(
    tx,
    {
      caller: identifier(principalId),
      operation,
      key: identifier(key),
      messageId: null,
      payloadDigest,
      receivedAtMs: 0,
    },
    "work",
  );
  if (checked.kind === "new") return undefined;
  if (checked.kind === "prior")
    return { payloadDigest, outcome: checked.outcome };
  // Another request holds this key. Its stored digest tells the caller so.
  const stored = first<{ payload_digest: string; outcome: string }>(
    tx,
    sql`SELECT payload_digest,outcome FROM replay
      WHERE caller=${principalId} AND operation=${operation} AND retry_key=${key}`,
  );
  const outcome = parseStoredJson(stored?.outcome);
  if (!stored || outcome === undefined || !validDigest(stored.payload_digest))
    invalid("invalid stored viewer replay");
  return { payloadDigest: stored.payload_digest, outcome };
}

function encodeControlBody(
  request: ViewerWorkRecord,
  attempt: number | null,
  reasonDigest: string | null,
  nowMs: number,
): string {
  if (
    request.attribution !== undefined &&
    (!isStoredAttribution(request.attribution) ||
      request.attribution.principalId !== request.principalId)
  ) {
    throw new HubStorageError(
      "invalid-input",
      "invalid work request attribution",
    );
  }
  return canonicalJson({
    args: request.arguments,
    attempt,
    ...(request.attribution === undefined
      ? {}
      : { attribution: request.attribution }),
    ...(request.action === "retry" && request.principalKind === "human"
      ? { byPerson: true }
      : {}),
    reasonDigest,
    recordedAtMs: nowMs,
    repoId: request.repoId,
    updatedAtMs: nowMs,
  });
}

/** The round that a person's "One more round" names, if this request is one. */
function roundAsked({
  action,
  arguments: { expectedInboxId },
}: ViewerWorkRecord): string | undefined {
  return action === "retry" && asksOneMoreRound(expectedInboxId)
    ? expectedInboxId
    : undefined;
}

/** The attempt a request stands on, or why it cannot be taken. */
function attemptFor(
  tx: Queries,
  request: ViewerWorkRecord,
  moreRound: string | undefined,
  nowMs: number,
) {
  const { action, workId, attempt } = request;
  if (moreRound !== undefined)
    return admitOneMoreRound(tx, workId, moreRound, nowMs);
  return action === "retry"
    ? grantRetrySlot(tx, workId, request.arguments, {
        isPerson: request.principalKind === "human",
        nowMs,
      })
    : ({ ok: true, attempt } as const);
}

function recordRequest(
  tx: Queries,
  opId: string,
  nowMs: number,
  request: ViewerWorkRecord,
  reasonDigest: string | null,
): Extract<Decision, { ok: false }> | undefined {
  const { action, workId, requestId } = request;
  if ("reason" in request.arguments)
    throw new HubStorageError(
      "invalid-input",
      "a request's reason is no stored argument",
    );
  const moreRound = roundAsked(request);
  const forPeople = action === "stop" || action === "release" || moreRound;
  if (forPeople && request.principalKind !== "human")
    return refuse("person-required");
  identifier(requestId);
  safeInteger(request.requestRevision, "request revision", 1);
  if (action === "hold" || action === "stop" || moreRound)
    openPullOrder(tx, workId, nowMs);
  const order = first<{ target: string }>(
    tx,
    sql`SELECT target FROM work_order WHERE p='work' AND work_id=${identifier(workId)}`,
  );
  if (!order) return refuse("not-found");
  const kept =
    action === "release" ? liftHold(tx, workId, nowMs, request) : undefined;
  if (kept) return kept;
  const granted = attemptFor(tx, request, moreRound, nowMs);
  if (!granted.ok) return granted;
  const body = encodeControlBody(request, granted.attempt, reasonDigest, nowMs);
  tx.run(sql`INSERT INTO control_request(p,request_id,target,action,actor,revision,arguments,disposition)
    VALUES ('work',${requestId},${workId},${action},${request.principalId},${request.requestRevision},${body},NULL)`);
  if (action === "hold" || action === "stop") endHeldWishes(tx, workId, action);
  if (action === "stop") endStoppedRounds(tx);
  tx.run(
    sql`UPDATE offer SET status='invalidated' WHERE p='work' AND status='pending'
      AND (work_id=${workId} OR json_extract(payload,'$.followup.issue')=${workId})`,
  );
  tx.run(sql`UPDATE work_order SET evaluation=evaluation+1,next_due=${nowMs}
    WHERE p='work' AND work_id=${workId}`);
  saveReplay(
    tx,
    {
      caller: identifier(request.principalId),
      operation: operations[action],
      key: identifier(request.key),
      messageId: null,
      payloadDigest: request.payloadDigest,
      receivedAtMs: nowMs,
    },
    "work",
    opId,
    request.outcome,
  );
  return undefined;
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A reason's text is never stored here, only its digest or null for none. */
function isArguments(value: unknown): value is Record<string, unknown> {
  return isJsonObject(value) && !("reason" in value);
}

function isReasonDigest(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && validDigest(value));
}

function isStoredAttribution(value: unknown): value is StoredWorkAttribution {
  if (!isJsonObject(value) || value.via !== "chat") return false;
  const required = [
    value.bridgeIdentity,
    value.workspaceId,
    value.chatUserId,
    value.forgeLogin,
    value.principalId,
    value.interactionId,
  ];
  const enterpriseOk =
    value.enterpriseId === null ||
    (typeof value.enterpriseId === "string" &&
      isIdentifier(value.enterpriseId));
  return (
    enterpriseOk &&
    required.every((item) => typeof item === "string" && isIdentifier(item))
  );
}

interface StoredControl {
  request_id: string;
  target: string;
  action: string;
  revision: bigint;
  disposition: string | null;
  arguments: string;
}

/** When a hold that is still in force as recorded reached its deadline. */
function passedDeadline(
  row: StoredControl,
  deadline: unknown,
  nowMs: number,
): number | undefined {
  return row.action === "hold" &&
    row.disposition === null &&
    typeof deadline === "number" &&
    Number.isSafeInteger(deadline) &&
    deadline <= nowMs
    ? deadline
    : undefined;
}

function decodeRequest(
  row: StoredControl,
  nowMs: number,
): StoredViewerRequest | undefined {
  const body = parseStoredJson(row.arguments);
  if (!isJsonObject(body)) invalid("invalid stored viewer request");
  // An administrator's hold or stop carries an empty body, not a viewer request.
  if (
    Object.keys(body).length === 0 &&
    (row.action === "hold" || row.action === "stop")
  )
    return undefined;
  const { args, attribution, reasonDigest, repoId, recordedAtMs, updatedAtMs } =
    body;
  if (
    !actions.has(row.action) ||
    !isArguments(args) ||
    (attribution !== undefined && !isStoredAttribution(attribution)) ||
    !isReasonDigest(reasonDigest) ||
    typeof repoId !== "string" ||
    !isIdentifier(repoId) ||
    (row.disposition !== null && !dispositions.has(row.disposition)) ||
    !isTime(recordedAtMs) ||
    !isTime(updatedAtMs)
  )
    invalid("invalid stored viewer request");
  const expiredAtMs = passedDeadline(row, args.holdUntilAtMs, nowMs);
  return {
    requestId: row.request_id,
    action: row.action as ViewerWorkAction,
    workId: row.target,
    requestRevision: storedInteger(row.revision, "control_request.revision", 1),
    state:
      expiredAtMs === undefined
        ? ((row.disposition ?? "recorded") as StoredViewerRequest["state"])
        : "expired",
    repoId,
    recordedAtMs,
    updatedAtMs: expiredAtMs ?? updatedAtMs,
    reasonDigest,
    ...(attribution === undefined ? {} : { attribution }),
  };
}

/** A viewer request by ID, or undefined when none is stored under it. */
export function storedViewerRequest(
  db: Queries,
  requestId: string,
  nowMs: number,
): StoredViewerRequest | undefined {
  const row = first<StoredControl>(
    db,
    sql`SELECT request_id,target,action,revision,disposition,arguments FROM control_request
      WHERE p='work' AND request_id=${requestId} AND actor<>'hub'`,
  );
  return row && decodeRequest(row, safeInteger(nowMs, "Hub clock"));
}

export function controlOperations(
  mutate: RecoveryMutation,
  read: Queries,
  serving: () => boolean,
  now: () => number,
  report: (failure: unknown) => void,
) {
  /** A person gets a general answer, so the cause goes to the Hub's operator. */
  function reported(error: unknown): never {
    report(error);
    throw error;
  }

  return {
    /**
     * Run a synchronous viewer decision inside the one writer. The caller's
     * rows commit, with their replay record, only when it keeps them and has
     * recorded a request. Any other outcome rolls back and appends nothing.
     * A decision records at most one request.
     */
    async decideViewerWork<T>(
      retryKey: string,
      run: (rows: ViewerWorkRows) => ViewerWorkDecision<T>,
    ) {
      identifier(retryKey);
      let reason: RecoveryEvidence | undefined;
      const outcome = await mutate(
        "work",
        ["directory"],
        (tx, opId) => {
          const { nowMs } = decidedNow({ nowMs: 0 }, now);
          let recorded = false;
          const decided = run({
            nowMs,
            workState: (workId) => readState(tx, identifier(workId), nowMs),
            replay: (principalId, action, key, payloadDigest) =>
              readReplay(tx, principalId, action, key, payloadDigest),
            record(request) {
              if (recorded)
                throw new HubStorageError(
                  "invalid-input",
                  "a viewer decision records one request",
                );
              reason =
                request.reason === null
                  ? undefined
                  : reasonEvidence(request.requestId, request.reason);
              const refusal = recordRequest(
                tx,
                opId,
                nowMs,
                request,
                reason?.digest ?? null,
              );
              recorded = refusal === undefined;
              return refusal;
            },
          });
          return {
            ...(decided.keep && recorded ? changed : unchanged),
            value: decided.value,
          };
        },
        { retryKey, evidence: () => reason },
      ).catch(reported);
      if (outcome.ok) return { ok: true, value: outcome.value } as const;
      // The coordinator reports the failure that paused it.
      if (outcome.code !== "recovery-paused") report(outcome);
      return outcome;
    },

    /** A request by ID, or undefined when none is stored under it. */
    findViewerRequest(requestId: string) {
      if (!serving()) return refuse("recovery-paused");
      if (!isIdentifier(requestId))
        return { ok: true, value: undefined } as const;
      try {
        const value = readQuery(() =>
          storedViewerRequest(read, requestId, now()),
        );
        return { ok: true, value } as const;
      } catch (error) {
        return reported(error);
      }
    },
  };
}
