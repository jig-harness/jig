// Scope: recovery-logged, fenced storage operations for the Slack Socket Mode
// interaction journal (`pending_delivery` in `work` under `slack-action:`).
// Non-personal metadata, acknowledgement state, and retry scheduling live in
// `pending_delivery` (and immutable replay payloads). Personal/free-text data
// (input, receipt/attribution, refusal reason, and minimal subject association)
// live strictly in erasable `recovery_evidence` records purged on settlement,
// retention pruning, and subject erasure. Legacy `main`-format rows carrying
// inline receipts or refusals remain readable for replay, retention, and erasure.
import { sql } from "drizzle-orm/sql";
import type {
  AdmitInteractionResult,
  AdmittedInteraction,
  BridgeFailureCode,
  ChatActionReceipt,
  InteractionSubject,
  PendingInteractionCursor,
  PersistedInteractionInput,
} from "../core/chat/bridge-types.ts";
import {
  mergeInteractionSubjects,
  validateInteractionSubject,
  validateSettleInput,
} from "../core/chat/bridge-validate.ts";
import type {
  HostedRecoveryLog,
  RecoveryEvidence,
  RecoveryFence,
} from "../recovery-log/port.ts";
import {
  buildHydratedSettled,
  chatActionEvidenceObject,
  clampLimit,
  encodeEvidence,
  evidenceMatchesSubject,
  isRecoverableAckState,
  isSafeMs,
  MAX_SCAN_LIMIT,
  maxEvidenceRev,
  parseEvidenceBytes,
  parseJournalArguments,
  parseSettledMetadata,
  serializeArguments,
  serializeSettled,
  type StoredJournalArguments,
  type StoredJournalEvidence,
  type StoredSettledMetadata,
  subjectHasAll,
  validateAdmitFields,
} from "./chat-journal-codec.ts";
import {
  changed,
  first,
  type Queries,
  readQuery,
  unchanged,
} from "./connection.ts";
import { deleteUnchangedRows, WORK_PARTITION } from "./chat-journal-rows.ts";
import { ACTION_DESTINATION_PREFIX } from "./chat-row-keys.ts";
import { readVerifiedEvidence } from "./evidence.ts";
import { purgedThrough } from "./purged.ts";
import type { RecoveryMutation, RecoveryPurge } from "./recovered.ts";

const MAX_CONCURRENCY_RETRIES = 3;

/** How long a pre-send acknowledgement intent waits for a Slack redelivery
 * before recovery refuses it. Socket Mode gives no receipt for the ack frame,
 * so an intent whose send was never recorded is refused, never run or lost. */
export const UNCONFIRMED_ACK_REFUSAL_MS = 10 * 60_000;

export type ChatJournalResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string };

interface RawJournalRow {
  delivery_id: string;
  destination: string;
  occurrence: string;
  due_ms: bigint | null;
  arguments: string;
  receipt: string | null;
}

interface ParsedRow {
  readonly row: RawJournalRow;
  readonly destination: string;
  readonly objectId: string;
  readonly args: StoredJournalArguments;
  readonly settled: StoredSettledMetadata | undefined;
  readonly prevRev: number;
  readonly evRev: number | undefined;
  readonly evDigest: string | undefined;
}

interface LoadedEvidence {
  readonly evidence?: StoredJournalEvidence;
  readonly purged: boolean;
}

const destinationOf = (workspaceId: string) =>
  `${ACTION_DESTINATION_PREFIX}${workspaceId}`;

function parseRowMetadata(
  workspaceId: string,
  row: RawJournalRow,
): ChatJournalResult<ParsedRow> {
  const args = parseJournalArguments(row.arguments);
  if (args === undefined) return { ok: false, code: "corrupt-journal" };
  const settled =
    row.receipt === null
      ? undefined
      : parseSettledMetadata(row.receipt, workspaceId, row.occurrence);
  if (row.receipt !== null && settled === undefined) {
    return { ok: false, code: "corrupt-journal" };
  }
  return {
    ok: true,
    value: {
      row,
      destination: row.destination,
      objectId: chatActionEvidenceObject(workspaceId, row.occurrence),
      args,
      settled,
      prevRev: maxEvidenceRev(args, settled),
      evRev: settled === undefined ? args.evidenceRev : settled.evidenceRev,
      evDigest:
        settled === undefined ? args.evidenceDigest : settled.evidenceDigest,
    },
  };
}

export function chatJournalOperations(
  mutate: RecoveryMutation,
  read: Queries,
  purge: RecoveryPurge,
  serving: () => boolean,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
) {
  function readRawRow(
    destination: string,
    interactionId: string,
  ): RawJournalRow | undefined {
    return readQuery(() =>
      first<RawJournalRow>(
        read,
        sql`SELECT delivery_id,destination,occurrence,due_ms,arguments,receipt FROM pending_delivery
          WHERE p=${WORK_PARTITION} AND destination=${destination} AND occurrence=${interactionId}`,
      ),
    );
  }

  async function purgeActionEvidence(
    workspaceId: string,
    interactionId: string,
    throughRev: number,
  ): Promise<ChatJournalResult<void>> {
    if (throughRev <= 0) return { ok: true, value: undefined };
    const purged = await purge(
      {
        objectId: chatActionEvidenceObject(workspaceId, interactionId),
        throughRevision: throughRev,
      },
      () => undefined,
    );
    if (!purged.ok) return { ok: false, code: purged.code };
    return { ok: true, value: undefined };
  }

  async function readEvidencePayload(
    workspaceId: string,
    interactionId: string,
    rev: number | undefined,
    digest: string | undefined,
    settled: StoredSettledMetadata | undefined,
  ): Promise<ChatJournalResult<LoadedEvidence>> {
    if (settled?.legacyEvidence !== undefined) {
      return {
        ok: true,
        value: { evidence: settled.legacyEvidence, purged: false },
      };
    }
    if (rev === undefined || digest === undefined) {
      return { ok: true, value: { purged: false } };
    }
    const objectId = chatActionEvidenceObject(workspaceId, interactionId);
    if (readQuery(() => purgedThrough(read, objectId)) >= rev) {
      return { ok: true, value: { purged: true } };
    }
    const loaded = await readVerifiedEvidence(read, log, fence, serving, {
      objectId,
      revision: rev,
      digest,
    });
    if (!loaded.ok) return { ok: false, code: loaded.code };
    if (loaded.value === undefined) {
      if (readQuery(() => purgedThrough(read, objectId)) >= rev) {
        return { ok: true, value: { purged: true } };
      }
      return { ok: false, code: "corrupt-journal" };
    }
    const parsed = parseEvidenceBytes(
      loaded.value,
      workspaceId,
      interactionId,
      settled?.status,
    );
    if (parsed === undefined) return { ok: false, code: "corrupt-journal" };
    return { ok: true, value: { evidence: parsed, purged: false } };
  }

  async function loadParsedWithEvidence(
    workspaceId: string,
    interactionId: string,
  ): Promise<
    ChatJournalResult<{ parsed: ParsedRow; loaded: LoadedEvidence } | undefined>
  > {
    if (!serving()) return { ok: false, code: "recovery-paused" };
    const row = readRawRow(destinationOf(workspaceId), interactionId);
    if (row === undefined) return { ok: true, value: undefined };
    const parsed = parseRowMetadata(workspaceId, row);
    if (!parsed.ok) return parsed;
    const loaded = await readEvidencePayload(
      workspaceId,
      interactionId,
      parsed.value.evRev,
      parsed.value.evDigest,
      parsed.value.settled,
    );
    if (!loaded.ok) return loaded;
    return { ok: true, value: { parsed: parsed.value, loaded: loaded.value } };
  }

  async function rewriteEvidenceRow(
    workspaceId: string,
    interactionId: string,
    parsed: ParsedRow,
    payload: StoredJournalEvidence,
    applyRow: (
      tx: Queries,
      deliveryId: string,
      nextRev: number,
      digest: string,
    ) => void,
  ): Promise<ChatJournalResult<"updated" | "raced" | "done">> {
    let preparedEvidence: RecoveryEvidence | undefined;
    const written = await mutate(
      WORK_PARTITION,
      [],
      (tx) => {
        const current = first<{
          delivery_id: string;
          arguments: string;
          receipt: string | null;
        }>(
          tx,
          sql`SELECT delivery_id,arguments,receipt FROM pending_delivery
            WHERE p=${WORK_PARTITION} AND destination=${parsed.destination} AND occurrence=${interactionId}`,
        );
        if (current === undefined) {
          return { ...unchanged, value: "done" as const };
        }
        if (
          current.arguments !== parsed.row.arguments ||
          current.receipt !== parsed.row.receipt
        ) {
          return { ...unchanged, value: "raced" as const };
        }
        // Refuse to write new evidence once erasure or retention purged this row's revision.
        const purgedRev = purgedThrough(tx, parsed.objectId);
        if (parsed.evRev !== undefined && purgedRev >= parsed.evRev) {
          return { ...unchanged, value: "done" as const };
        }
        const nextRev = Math.max(parsed.prevRev, purgedRev) + 1;
        preparedEvidence = encodeEvidence(parsed.objectId, nextRev, payload);
        applyRow(tx, current.delivery_id, nextRev, preparedEvidence.digest);
        return { ...changed, value: "updated" as const };
      },
      { evidence: () => preparedEvidence },
    );
    if (!written.ok) return { ok: false, code: written.code };
    if (written.value === "updated" && parsed.prevRev > 0) {
      const purged = await purgeActionEvidence(
        workspaceId,
        interactionId,
        parsed.prevRev,
      );
      if (!purged.ok) return purged;
    }
    return { ok: true, value: written.value };
  }

  async function mutatePendingArgs(
    workspaceId: string,
    interactionId: string,
    transform: (
      args: StoredJournalArguments,
      dueMs: bigint | null,
    ) =>
      | { readonly args: StoredJournalArguments; readonly dueMs: number | null }
      | undefined,
  ): Promise<ChatJournalResult<void>> {
    if (workspaceId.length === 0 || interactionId.length === 0) {
      return { ok: false, code: "invalid-input" };
    }
    const destination = destinationOf(workspaceId);
    const written = await mutate(WORK_PARTITION, [], (tx) => {
      const existing = first<{
        delivery_id: string;
        due_ms: bigint | null;
        arguments: string;
        receipt: string | null;
      }>(
        tx,
        sql`SELECT delivery_id,due_ms,arguments,receipt FROM pending_delivery
          WHERE p=${WORK_PARTITION} AND destination=${destination} AND occurrence=${interactionId}`,
      );
      if (existing === undefined || existing.receipt !== null) {
        return { ...unchanged, value: { ok: true as const, value: undefined } };
      }
      const args = parseJournalArguments(existing.arguments);
      if (args === undefined) {
        return {
          ...unchanged,
          value: { ok: false as const, code: "corrupt-journal" },
        };
      }
      const next = transform(args, existing.due_ms);
      if (next === undefined) {
        return { ...unchanged, value: { ok: true as const, value: undefined } };
      }
      tx.run(
        sql`UPDATE pending_delivery SET due_ms=${next.dueMs},arguments=${serializeArguments(next.args)}
          WHERE p=${WORK_PARTITION} AND delivery_id=${existing.delivery_id}`,
      );
      return { ...changed, value: { ok: true as const, value: undefined } };
    });
    if (!written.ok) return { ok: false, code: written.code };
    return written.value;
  }

  async function hydrateRow(
    workspaceId: string,
    row: RawJournalRow,
  ): Promise<ChatJournalResult<AdmittedInteraction>> {
    const parsed = parseRowMetadata(workspaceId, row);
    if (!parsed.ok) return parsed;
    const { args, settled, evRev, evDigest } = parsed.value;
    const ev = await readEvidencePayload(
      workspaceId,
      row.occurrence,
      evRev,
      evDigest,
      settled,
    );
    if (!ev.ok) return ev;
    const base = {
      workspaceId,
      interactionId: row.occurrence,
      payloadDigest: args.payloadDigest,
      admittedAtMs: args.admittedAtMs,
      ackState: args.ackState,
      ...(ev.value.evidence?.subject === undefined
        ? {}
        : { subject: ev.value.evidence.subject }),
    };
    if (settled === undefined) {
      return {
        ok: true,
        value: {
          ...base,
          status: "pending",
          attempts: args.attempts,
          ...(row.due_ms === null ? {} : { dueMs: Number(row.due_ms) }),
          ...(ev.value.evidence?.input === undefined
            ? {}
            : { input: ev.value.evidence.input }),
        },
      };
    }
    return buildHydratedSettled(
      base,
      settled.status,
      ev.value.evidence,
      ev.value.purged,
    );
  }

  async function eraseSubjectPass(input: {
    readonly workspaceId?: string;
    readonly chatUserId?: string;
    readonly principalId?: string;
  }): Promise<ChatJournalResult<{ deleted: number; raced: number }>> {
    if (!serving()) return { ok: false, code: "recovery-paused" };
    const rows = readQuery(() =>
      input.workspaceId === undefined
        ? read.all<RawJournalRow>(
            sql`SELECT delivery_id,destination,occurrence,due_ms,arguments,receipt FROM pending_delivery
                WHERE p=${WORK_PARTITION} AND destination LIKE ${`${ACTION_DESTINATION_PREFIX}%`}`,
          )
        : read.all<RawJournalRow>(
            sql`SELECT delivery_id,destination,occurrence,due_ms,arguments,receipt FROM pending_delivery
                WHERE p=${WORK_PARTITION} AND destination=${destinationOf(input.workspaceId)}`,
          ),
    );
    const matched: Array<{
      readonly deliveryId: string;
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly throughRev: number;
      readonly arguments: string;
      readonly receipt: string | null;
    }> = [];
    for (const row of rows) {
      const workspaceId = row.destination.slice(
        ACTION_DESTINATION_PREFIX.length,
      );
      const parsed = parseRowMetadata(workspaceId, row);
      if (!parsed.ok) return parsed;
      const loaded = await readEvidencePayload(
        workspaceId,
        row.occurrence,
        parsed.value.evRev,
        parsed.value.evDigest,
        parsed.value.settled,
      );
      if (!loaded.ok) return loaded;
      if (
        evidenceMatchesSubject(
          loaded.value.evidence,
          input.chatUserId,
          input.principalId,
        )
      ) {
        matched.push({
          deliveryId: row.delivery_id,
          workspaceId,
          interactionId: row.occurrence,
          throughRev: parsed.value.prevRev,
          arguments: row.arguments,
          receipt: row.receipt,
        });
      }
    }
    if (matched.length === 0)
      return { ok: true, value: { deleted: 0, raced: 0 } };
    for (const item of matched) {
      if (item.throughRev > 0) {
        const purged = await purgeActionEvidence(
          item.workspaceId,
          item.interactionId,
          item.throughRev,
        );
        if (!purged.ok) return purged;
      }
    }
    return deleteUnchangedRows(mutate, matched);
  }

  async function retryEvidenceUpdate(
    workspaceId: string,
    interactionId: string,
    plan: (
      parsed: ParsedRow,
      loaded: LoadedEvidence,
    ) =>
      | {
          readonly payload: StoredJournalEvidence;
          readonly applyRow: (
            tx: Queries,
            deliveryId: string,
            nextRev: number,
            digest: string,
          ) => void;
        }
      | undefined,
  ): Promise<ChatJournalResult<void>> {
    for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt += 1) {
      const current = await loadParsedWithEvidence(workspaceId, interactionId);
      if (!current.ok) return current;
      if (current.value === undefined || current.value.loaded.purged) {
        return { ok: true, value: undefined };
      }
      const next = plan(current.value.parsed, current.value.loaded);
      if (next === undefined) return { ok: true, value: undefined };
      const rewritten = await rewriteEvidenceRow(
        workspaceId,
        interactionId,
        current.value.parsed,
        next.payload,
        next.applyRow,
      );
      if (!rewritten.ok) return rewritten;
      if (rewritten.value === "raced") continue;
      return { ok: true, value: undefined };
    }
    return { ok: false, code: "hub-busy" };
  }

  async function insertAdmittedRow(
    destination: string,
    objectId: string,
    input: {
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly payloadDigest: string;
      readonly nowMs: number;
    },
    validatedInput: PersistedInteractionInput | undefined,
    subject: InteractionSubject | undefined,
  ) {
    let preparedEvidence: RecoveryEvidence | undefined;
    const hasEvidence = validatedInput !== undefined || subject !== undefined;
    return mutate(
      WORK_PARTITION,
      [],
      (tx) => {
        const raced = first<{ delivery_id: string }>(
          tx,
          sql`SELECT delivery_id FROM pending_delivery
            WHERE p=${WORK_PARTITION} AND destination=${destination} AND occurrence=${input.interactionId}`,
        );
        if (raced !== undefined) {
          return { ...unchanged, value: { kind: "raced" as const } };
        }
        let evidenceRev: number | undefined;
        let evidenceDigest: string | undefined;
        if (hasEvidence) {
          evidenceRev = purgedThrough(tx, objectId) + 1;
          preparedEvidence = encodeEvidence(objectId, evidenceRev, {
            ...(validatedInput === undefined ? {} : { input: validatedInput }),
            ...(subject === undefined ? {} : { subject }),
          });
          evidenceDigest = preparedEvidence.digest;
        }
        const argsJson = serializeArguments({
          payloadDigest: input.payloadDigest,
          admittedAtMs: input.nowMs,
          ackState: "unacked",
          attempts: 0,
          ...(evidenceRev === undefined || evidenceDigest === undefined
            ? {}
            : { evidenceRev, evidenceDigest }),
        });
        const deliveryId = `${destination}:${input.interactionId}`;
        tx.run(
          sql`INSERT INTO pending_delivery (p,delivery_id,occurrence,destination,first_send,due_ms,arguments,receipt)
            VALUES (${WORK_PARTITION},${deliveryId},${input.interactionId},${destination},${input.nowMs},NULL,${argsJson},NULL)`,
        );
        return {
          ...changed,
          value: {
            kind: "admitted" as const,
            record: {
              workspaceId: input.workspaceId,
              interactionId: input.interactionId,
              payloadDigest: input.payloadDigest,
              status: "pending",
              admittedAtMs: input.nowMs,
              ackState: "unacked",
              attempts: 0,
              ...(subject === undefined ? {} : { subject }),
              ...(validatedInput === undefined
                ? {}
                : { input: validatedInput }),
            } as AdmittedInteraction,
          },
        };
      },
      { evidence: () => preparedEvidence },
    );
  }

  async function admitExistingRow(
    workspaceId: string,
    row: RawJournalRow,
    payloadDigest: string,
  ): Promise<ChatJournalResult<AdmitInteractionResult>> {
    const hydrated = await hydrateRow(workspaceId, row);
    if (!hydrated.ok) return hydrated;
    return hydrated.value.payloadDigest !== payloadDigest
      ? { ok: true, value: { kind: "payload-mismatch" } }
      : { ok: true, value: { kind: "existing", record: hydrated.value } };
  }

  async function purgeRowsEvidence(
    workspaceId: string,
    candidates: readonly RawJournalRow[],
  ): Promise<ChatJournalResult<void>> {
    for (const row of candidates) {
      const args = parseJournalArguments(row.arguments);
      const settled =
        row.receipt === null
          ? undefined
          : parseSettledMetadata(row.receipt, workspaceId, row.occurrence);
      const throughRev = args === undefined ? 0 : maxEvidenceRev(args, settled);
      if (throughRev === 0) continue;
      const purged = await purgeActionEvidence(
        workspaceId,
        row.occurrence,
        throughRev,
      );
      if (!purged.ok) return purged;
    }
    return { ok: true, value: undefined };
  }

  return {
    async admitChatInteraction(input: {
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly payloadDigest: string;
      readonly nowMs: number;
      readonly input?: PersistedInteractionInput;
      readonly subject?: InteractionSubject;
    }): Promise<ChatJournalResult<AdmitInteractionResult>> {
      const checked = validateAdmitFields(input);
      if (!checked.ok) return checked;
      const destination = destinationOf(input.workspaceId);
      const objectId = chatActionEvidenceObject(
        input.workspaceId,
        input.interactionId,
      );
      for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt += 1) {
        if (!serving()) return { ok: false, code: "recovery-paused" };
        const preExisting = readRawRow(destination, input.interactionId);
        if (preExisting !== undefined) {
          return admitExistingRow(
            input.workspaceId,
            preExisting,
            input.payloadDigest,
          );
        }
        const written = await insertAdmittedRow(
          destination,
          objectId,
          input,
          checked.validatedInput,
          checked.subject,
        );
        if (!written.ok) return { ok: false, code: written.code };
        if (written.value.kind === "admitted") {
          return { ok: true, value: written.value };
        }
      }
      return { ok: false, code: "hub-busy" };
    },

    async acknowledgeChatInteraction(input: {
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly acknowledgedAtMs: number;
      readonly phase?: "begin" | "confirm" | "cancel";
    }): Promise<ChatJournalResult<void>> {
      if (!isSafeMs(input.acknowledgedAtMs)) {
        return { ok: false, code: "invalid-input" };
      }
      const phase = input.phase ?? "confirm";
      return mutatePendingArgs(
        input.workspaceId,
        input.interactionId,
        (args) => {
          if (phase === "begin") {
            if (args.ackState !== "unacked") return undefined;
            return {
              args: { ...args, ackState: "acking", attempts: 0 },
              dueMs: input.acknowledgedAtMs + UNCONFIRMED_ACK_REFUSAL_MS,
            };
          }
          if (phase === "cancel") {
            if (args.ackState !== "acking" || args.attempts !== 0)
              return undefined;
            return {
              args: { ...args, ackState: "unacked", attempts: 0 },
              dueMs: null,
            };
          }
          if (args.ackState === "acked") return undefined;
          return {
            args: { ...args, ackState: "acked", attempts: 0 },
            dueMs: input.acknowledgedAtMs,
          };
        },
      );
    },

    async deferPendingChatInteraction(input: {
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly nextAttemptAtMs: number;
    }): Promise<ChatJournalResult<void>> {
      if (!isSafeMs(input.nextAttemptAtMs)) {
        return { ok: false, code: "invalid-input" };
      }
      return mutatePendingArgs(
        input.workspaceId,
        input.interactionId,
        (args) => {
          if (!isRecoverableAckState(args.ackState)) return undefined;
          return {
            args: { ...args, attempts: args.attempts + 1 },
            dueMs: input.nextAttemptAtMs,
          };
        },
      );
    },

    async recordChatInteractionSubject(input: {
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly subject: InteractionSubject;
    }): Promise<ChatJournalResult<void>> {
      if (input.workspaceId.length === 0 || input.interactionId.length === 0) {
        return { ok: false, code: "invalid-input" };
      }
      const incoming = validateInteractionSubject(input.subject);
      if (incoming === undefined) return { ok: false, code: "invalid-input" };
      if (
        incoming.chatUserId === undefined &&
        incoming.principalId === undefined
      ) {
        return { ok: true, value: undefined };
      }
      return retryEvidenceUpdate(
        input.workspaceId,
        input.interactionId,
        (parsed, loaded) => {
          const merged = mergeInteractionSubjects(
            loaded.evidence?.subject,
            loaded.evidence?.input === undefined
              ? undefined
              : { chatUserId: loaded.evidence.input.actor.chatUserId },
            loaded.evidence?.receipt === undefined
              ? undefined
              : {
                  chatUserId: loaded.evidence.receipt.attribution.chatUserId,
                  principalId: loaded.evidence.receipt.attribution.principalId,
                },
            incoming,
          );
          if (
            merged === undefined ||
            subjectHasAll(loaded.evidence?.subject, incoming)
          ) {
            return undefined;
          }
          return {
            payload: { ...loaded.evidence, subject: merged },
            applyRow: (tx, deliveryId, nextRev, digest) => {
              if (parsed.settled === undefined) {
                tx.run(
                  sql`UPDATE pending_delivery SET arguments=${serializeArguments(
                    {
                      ...parsed.args,
                      evidenceRev: nextRev,
                      evidenceDigest: digest,
                    },
                  )} WHERE p=${WORK_PARTITION} AND delivery_id=${deliveryId}`,
                );
              } else {
                tx.run(
                  sql`UPDATE pending_delivery SET receipt=${serializeSettled({
                    status: parsed.settled.status,
                    evidenceRev: nextRev,
                    evidenceDigest: digest,
                  })} WHERE p=${WORK_PARTITION} AND delivery_id=${deliveryId}`,
                );
              }
            },
          };
        },
      );
    },

    async settleChatInteraction(input: {
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly status: "done" | "refused";
      readonly receipt?: ChatActionReceipt;
      readonly refusalCode?: BridgeFailureCode;
      readonly refusalReason?: string;
      readonly subject?: InteractionSubject;
    }): Promise<ChatJournalResult<void>> {
      const validated = validateSettleInput(input);
      if (validated === undefined) {
        return { ok: false, code: "invalid-receipt" };
      }
      const incomingSubject =
        input.subject === undefined
          ? undefined
          : validateInteractionSubject(input.subject);
      if (input.subject !== undefined && incomingSubject === undefined) {
        return { ok: false, code: "invalid-receipt" };
      }
      return retryEvidenceUpdate(
        input.workspaceId,
        input.interactionId,
        (parsed, loaded) => {
          if (parsed.settled?.status === "done") return undefined;
          if (
            parsed.settled?.status === "refused" &&
            validated.status !== "done"
          ) {
            return undefined;
          }
          const mergedSubject = mergeInteractionSubjects(
            loaded.evidence?.subject,
            loaded.evidence?.input === undefined
              ? undefined
              : { chatUserId: loaded.evidence.input.actor.chatUserId },
            incomingSubject,
            validated.status === "done"
              ? {
                  chatUserId: validated.receipt.attribution.chatUserId,
                  principalId: validated.receipt.attribution.principalId,
                }
              : undefined,
          );
          const payload: StoredJournalEvidence = {
            ...(mergedSubject === undefined ? {} : { subject: mergedSubject }),
            ...(validated.status === "done"
              ? { receipt: validated.receipt }
              : {
                  refusalCode: validated.refusalCode,
                  refusalReason: validated.refusalReason,
                }),
          };
          return {
            payload,
            applyRow: (tx, deliveryId, nextRev, digest) => {
              const minimalArgs = serializeArguments({
                payloadDigest: parsed.args.payloadDigest,
                admittedAtMs: parsed.args.admittedAtMs,
                ackState: parsed.args.ackState,
                attempts: 0,
              });
              const settledMeta = serializeSettled({
                status: validated.status,
                evidenceRev: nextRev,
                evidenceDigest: digest,
              });
              tx.run(
                sql`UPDATE pending_delivery SET due_ms=NULL,arguments=${minimalArgs},receipt=${settledMeta}
                  WHERE p=${WORK_PARTITION} AND delivery_id=${deliveryId}`,
              );
            },
          };
        },
      );
    },

    async listPendingChatInteractions(input: {
      readonly workspaceId: string;
      readonly limit?: number;
      readonly dueBeforeMs?: number;
      readonly after?: PendingInteractionCursor;
    }): Promise<ChatJournalResult<readonly AdmittedInteraction[]>> {
      if (!serving()) return { ok: false, code: "recovery-paused" };
      if (input.dueBeforeMs !== undefined && !isSafeMs(input.dueBeforeMs)) {
        return { ok: false, code: "invalid-input" };
      }
      if (
        input.after !== undefined &&
        (!isSafeMs(input.after.dueMs) || input.after.interactionId.length === 0)
      ) {
        return { ok: false, code: "invalid-input" };
      }
      const bounded = clampLimit(input.limit);
      if (bounded === 0) return { ok: true, value: [] };
      const destination = destinationOf(input.workspaceId);
      const dueFilter =
        input.dueBeforeMs === undefined
          ? sql`AND due_ms IS NOT NULL`
          : sql`AND due_ms IS NOT NULL AND due_ms<=${input.dueBeforeMs}`;
      const cursorFilter =
        input.after === undefined
          ? sql``
          : sql`AND (due_ms>${input.after.dueMs} OR (due_ms=${input.after.dueMs} AND occurrence>${input.after.interactionId}))`;
      // A pre-send intent becomes due once its redelivery window passes, and
      // recovery refuses it.
      const rows = readQuery(() =>
        read.all<RawJournalRow>(
          sql`SELECT delivery_id,destination,occurrence,due_ms,arguments,receipt FROM pending_delivery
            WHERE p=${WORK_PARTITION} AND destination=${destination} AND receipt IS NULL
              ${dueFilter} ${cursorFilter}
            ORDER BY due_ms ASC,occurrence ASC LIMIT ${bounded}`,
        ),
      );
      const pending: AdmittedInteraction[] = [];
      for (const row of rows) {
        const hydrated = await hydrateRow(input.workspaceId, row);
        if (!hydrated.ok) return hydrated;
        const state = hydrated.value.ackState;
        if (!isRecoverableAckState(state) && state !== "acking") continue;
        pending.push(hydrated.value);
      }
      return { ok: true, value: pending };
    },

    async pruneSettledChatInteractions(input: {
      readonly workspaceId: string;
      readonly settledBeforeMs: number;
      readonly limit?: number;
    }): Promise<ChatJournalResult<number>> {
      if (!isSafeMs(input.settledBeforeMs)) {
        return { ok: false, code: "invalid-input" };
      }
      if (!serving()) return { ok: false, code: "recovery-paused" };
      const bounded = clampLimit(input.limit ?? MAX_SCAN_LIMIT);
      if (bounded === 0) return { ok: true, value: 0 };
      const candidates = readQuery(() =>
        read.all<RawJournalRow>(
          sql`SELECT delivery_id,destination,occurrence,due_ms,arguments,receipt FROM pending_delivery
            WHERE p=${WORK_PARTITION} AND destination=${destinationOf(input.workspaceId)}
              AND receipt IS NOT NULL AND first_send<=${input.settledBeforeMs}
            ORDER BY first_send ASC,delivery_id ASC LIMIT ${bounded}`,
        ),
      );
      if (candidates.length === 0) return { ok: true, value: 0 };
      const purged = await purgeRowsEvidence(input.workspaceId, candidates);
      if (!purged.ok) return purged;
      const written = await deleteUnchangedRows(
        mutate,
        candidates.map((row) => ({
          deliveryId: row.delivery_id,
          arguments: row.arguments,
          receipt: row.receipt,
        })),
      );
      if (!written.ok) return written;
      return { ok: true, value: written.value.deleted };
    },

    async eraseChatInteractionSubject(input: {
      readonly workspaceId?: string;
      readonly chatUserId?: string;
      readonly principalId?: string;
    }): Promise<ChatJournalResult<number>> {
      if (input.chatUserId === undefined && input.principalId === undefined) {
        return { ok: true, value: 0 };
      }
      let deleted = 0;
      for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt += 1) {
        const pass = await eraseSubjectPass(input);
        if (!pass.ok) return pass;
        deleted += pass.value.deleted;
        if (pass.value.raced === 0) return { ok: true, value: deleted };
      }
      return { ok: false, code: "hub-busy" };
    },
  };
}
