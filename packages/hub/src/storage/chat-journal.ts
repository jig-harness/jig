// Scope: recovery-logged, fenced storage operations for the Slack Socket Mode
// interaction journal (`pending_delivery` in `work` under `slack-action:`).
// Non-personal metadata, acknowledgement state, and retry scheduling live in
// `pending_delivery` (and immutable replay payloads). Personal/free-text data
// (input, receipt/attribution, refusal reason, and minimal subject association)
// live strictly in erasable `recovery_evidence` records purged on settlement,
// retention pruning, and subject erasure.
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
  validatePersistedInteractionInput,
  validateSettleInput,
} from "../core/chat/bridge-validate.ts";
import type {
  HostedRecoveryLog,
  RecoveryEvidence,
  RecoveryFence,
} from "../recovery-log/port.ts";
import {
  chatActionEvidenceObject,
  clampLimit,
  encodeEvidence,
  evidenceMatchesSubject,
  isSafeMs,
  MAX_SCAN_LIMIT,
  maxEvidenceRev,
  parseEvidenceBytes,
  parseJournalArguments,
  parseSettledMetadata,
  serializeArguments,
  serializeSettled,
  type StoredJournalEvidence,
  subjectHasAll,
} from "./chat-journal-codec.ts";
import {
  changed,
  first,
  type Queries,
  readQuery,
  unchanged,
} from "./connection.ts";
import { readVerifiedEvidence } from "./evidence.ts";
import { purgedThrough } from "./purged.ts";
import type { RecoveryMutation, RecoveryPurge } from "./recovered.ts";

const WORK_PARTITION = "work";
const ACTION_DESTINATION_PREFIX = "slack-action:";
const MAX_CONCURRENCY_RETRIES = 3;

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

export function chatJournalOperations(
  mutate: RecoveryMutation,
  read: Queries,
  purge: RecoveryPurge,
  serving: () => boolean,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
) {
  async function readEvidencePayload(
    workspaceId: string,
    interactionId: string,
    rev: number | undefined,
    digest: string | undefined,
    settledStatus: "done" | "refused" | undefined,
  ): Promise<
    ChatJournalResult<{
      readonly evidence?: StoredJournalEvidence;
      readonly purged: boolean;
    }>
  > {
    if (rev === undefined || digest === undefined) {
      return { ok: true, value: { purged: false } };
    }
    const objectId = chatActionEvidenceObject(workspaceId, interactionId);
    const alreadyPurged = readQuery(() => purgedThrough(read, objectId)) >= rev;
    if (alreadyPurged) return { ok: true, value: { purged: true } };
    const loaded = await readVerifiedEvidence(read, log, fence, serving, {
      objectId,
      revision: rev,
      digest,
    });
    if (!loaded.ok) return { ok: false, code: loaded.code };
    if (loaded.value === undefined) {
      const purgedNow = readQuery(() => purgedThrough(read, objectId)) >= rev;
      if (purgedNow) return { ok: true, value: { purged: true } };
      return { ok: false, code: "corrupt-journal" };
    }
    const parsed = parseEvidenceBytes(
      loaded.value,
      workspaceId,
      interactionId,
      settledStatus,
    );
    if (parsed === undefined) return { ok: false, code: "corrupt-journal" };
    return { ok: true, value: { evidence: parsed, purged: false } };
  }

  async function hydrateRow(
    workspaceId: string,
    interactionId: string,
    dueMs: bigint | null,
    argsRaw: string,
    receiptRaw: string | null,
  ): Promise<ChatJournalResult<AdmittedInteraction>> {
    const args = parseJournalArguments(argsRaw);
    if (args === undefined) return { ok: false, code: "corrupt-journal" };
    if (receiptRaw === null) {
      const ev = await readEvidencePayload(
        workspaceId,
        interactionId,
        args.evidenceRev,
        args.evidenceDigest,
        undefined,
      );
      if (!ev.ok) return ev;
      return {
        ok: true,
        value: {
          workspaceId,
          interactionId,
          payloadDigest: args.payloadDigest,
          status: "pending",
          admittedAtMs: args.admittedAtMs,
          ackState: args.ackState,
          attempts: args.attempts,
          ...(dueMs === null ? {} : { dueMs: Number(dueMs) }),
          ...(ev.value.evidence?.subject === undefined
            ? {}
            : { subject: ev.value.evidence.subject }),
          ...(ev.value.evidence?.input === undefined
            ? {}
            : { input: ev.value.evidence.input }),
        },
      };
    }
    const settledMeta = parseSettledMetadata(receiptRaw);
    if (settledMeta === undefined)
      return { ok: false, code: "corrupt-journal" };
    const ev = await readEvidencePayload(
      workspaceId,
      interactionId,
      settledMeta.evidenceRev,
      settledMeta.evidenceDigest,
      settledMeta.status,
    );
    if (!ev.ok) return ev;
    if (settledMeta.status === "done") {
      if (ev.value.evidence?.receipt === undefined && !ev.value.purged) {
        return { ok: false, code: "corrupt-journal" };
      }
      return {
        ok: true,
        value: {
          workspaceId,
          interactionId,
          payloadDigest: args.payloadDigest,
          status: "done",
          admittedAtMs: args.admittedAtMs,
          ackState: args.ackState,
          ...(ev.value.evidence?.subject === undefined
            ? {}
            : { subject: ev.value.evidence.subject }),
          ...(ev.value.evidence?.receipt === undefined
            ? {}
            : { receipt: ev.value.evidence.receipt }),
        },
      };
    }
    if (
      (ev.value.evidence?.refusalCode === undefined ||
        ev.value.evidence?.refusalReason === undefined) &&
      !ev.value.purged
    ) {
      return { ok: false, code: "corrupt-journal" };
    }
    return {
      ok: true,
      value: {
        workspaceId,
        interactionId,
        payloadDigest: args.payloadDigest,
        status: "refused",
        admittedAtMs: args.admittedAtMs,
        ackState: args.ackState,
        ...(ev.value.evidence?.subject === undefined
          ? {}
          : { subject: ev.value.evidence.subject }),
        ...(ev.value.evidence?.refusalCode === undefined
          ? {}
          : { refusalCode: ev.value.evidence.refusalCode }),
        ...(ev.value.evidence?.refusalReason === undefined
          ? {}
          : { refusalReason: ev.value.evidence.refusalReason }),
      },
    };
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

  return {
    async admitChatInteraction(input: {
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly payloadDigest: string;
      readonly nowMs: number;
      readonly input?: PersistedInteractionInput;
      readonly subject?: InteractionSubject;
    }): Promise<ChatJournalResult<AdmitInteractionResult>> {
      if (
        !isSafeMs(input.nowMs) ||
        input.workspaceId.length === 0 ||
        input.interactionId.length === 0 ||
        input.payloadDigest.length === 0
      ) {
        return { ok: false, code: "invalid-input" };
      }
      let validatedInput: PersistedInteractionInput | undefined;
      if (input.input !== undefined) {
        validatedInput = validatePersistedInteractionInput(
          input.input,
          input.workspaceId,
          input.interactionId,
        );
        if (validatedInput === undefined) {
          return { ok: false, code: "invalid-input" };
        }
      }
      let validatedSubject: InteractionSubject | undefined;
      if (input.subject !== undefined) {
        validatedSubject = validateInteractionSubject(input.subject);
        if (validatedSubject === undefined) {
          return { ok: false, code: "invalid-input" };
        }
      }
      const subject = mergeInteractionSubjects(
        validatedInput === undefined
          ? undefined
          : { chatUserId: validatedInput.actor.chatUserId },
        validatedSubject,
      );
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      const objectId = chatActionEvidenceObject(
        input.workspaceId,
        input.interactionId,
      );

      for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt += 1) {
        if (!serving()) return { ok: false, code: "recovery-paused" };
        const preExisting = readRawRow(destination, input.interactionId);
        if (preExisting !== undefined) {
          const hydrated = await hydrateRow(
            input.workspaceId,
            input.interactionId,
            preExisting.due_ms,
            preExisting.arguments,
            preExisting.receipt,
          );
          if (!hydrated.ok) return hydrated;
          if (hydrated.value.payloadDigest !== input.payloadDigest) {
            return { ok: true, value: { kind: "payload-mismatch" } };
          }
          return {
            ok: true,
            value: { kind: "existing", record: hydrated.value },
          };
        }

        let preparedEvidence: RecoveryEvidence | undefined;
        const hasEvidence =
          validatedInput !== undefined || subject !== undefined;
        const written = await mutate(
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
                ...(validatedInput === undefined
                  ? {}
                  : { input: validatedInput }),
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
    }): Promise<ChatJournalResult<void>> {
      if (
        !isSafeMs(input.acknowledgedAtMs) ||
        input.workspaceId.length === 0 ||
        input.interactionId.length === 0
      ) {
        return { ok: false, code: "invalid-input" };
      }
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      const written = await mutate(WORK_PARTITION, [], (tx) => {
        const existing = first<{
          delivery_id: string;
          arguments: string;
          receipt: string | null;
        }>(
          tx,
          sql`SELECT delivery_id,arguments,receipt FROM pending_delivery
            WHERE p=${WORK_PARTITION} AND destination=${destination} AND occurrence=${input.interactionId}`,
        );
        if (existing === undefined || existing.receipt !== null) {
          return {
            ...unchanged,
            value: { ok: true as const, value: undefined },
          };
        }
        const args = parseJournalArguments(existing.arguments);
        if (args === undefined) {
          return {
            ...unchanged,
            value: { ok: false as const, code: "corrupt-journal" },
          };
        }
        if (args.ackState === "acked") {
          return {
            ...unchanged,
            value: { ok: true as const, value: undefined },
          };
        }
        const nextArgs = serializeArguments({
          ...args,
          ackState: "acked",
          attempts: 0,
        });
        tx.run(
          sql`UPDATE pending_delivery SET due_ms=${input.acknowledgedAtMs},arguments=${nextArgs}
            WHERE p=${WORK_PARTITION} AND delivery_id=${existing.delivery_id}`,
        );
        return { ...changed, value: { ok: true as const, value: undefined } };
      });
      if (!written.ok) return { ok: false, code: written.code };
      return written.value;
    },

    async deferPendingChatInteraction(input: {
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly nextAttemptAtMs: number;
    }): Promise<ChatJournalResult<void>> {
      if (
        !isSafeMs(input.nextAttemptAtMs) ||
        input.workspaceId.length === 0 ||
        input.interactionId.length === 0
      ) {
        return { ok: false, code: "invalid-input" };
      }
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      const written = await mutate(WORK_PARTITION, [], (tx) => {
        const existing = first<{
          delivery_id: string;
          arguments: string;
          receipt: string | null;
        }>(
          tx,
          sql`SELECT delivery_id,arguments,receipt FROM pending_delivery
            WHERE p=${WORK_PARTITION} AND destination=${destination} AND occurrence=${input.interactionId}`,
        );
        if (existing === undefined || existing.receipt !== null) {
          return {
            ...unchanged,
            value: { ok: true as const, value: undefined },
          };
        }
        const args = parseJournalArguments(existing.arguments);
        if (args === undefined) {
          return {
            ...unchanged,
            value: { ok: false as const, code: "corrupt-journal" },
          };
        }
        if (args.ackState !== "acked") {
          return {
            ...unchanged,
            value: { ok: true as const, value: undefined },
          };
        }
        const nextArgs = serializeArguments({
          ...args,
          attempts: args.attempts + 1,
        });
        tx.run(
          sql`UPDATE pending_delivery SET due_ms=${input.nextAttemptAtMs},arguments=${nextArgs}
            WHERE p=${WORK_PARTITION} AND delivery_id=${existing.delivery_id}`,
        );
        return { ...changed, value: { ok: true as const, value: undefined } };
      });
      if (!written.ok) return { ok: false, code: written.code };
      return written.value;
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
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      const objectId = chatActionEvidenceObject(
        input.workspaceId,
        input.interactionId,
      );

      for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt += 1) {
        if (!serving()) return { ok: false, code: "recovery-paused" };
        const row = readRawRow(destination, input.interactionId);
        if (row === undefined) return { ok: true, value: undefined };
        const args = parseJournalArguments(row.arguments);
        if (args === undefined) return { ok: false, code: "corrupt-journal" };
        const settled =
          row.receipt === null ? undefined : parseSettledMetadata(row.receipt);
        if (row.receipt !== null && settled === undefined) {
          return { ok: false, code: "corrupt-journal" };
        }
        const prevRev = maxEvidenceRev(args, settled);
        const evRev =
          settled === undefined ? args.evidenceRev : settled.evidenceRev;
        const evDigest =
          settled === undefined ? args.evidenceDigest : settled.evidenceDigest;
        const loaded = await readEvidencePayload(
          input.workspaceId,
          input.interactionId,
          evRev,
          evDigest,
          settled?.status,
        );
        if (!loaded.ok) return loaded;
        if (loaded.value.purged) return { ok: true, value: undefined };
        const merged = mergeInteractionSubjects(
          loaded.value.evidence?.subject,
          loaded.value.evidence?.input === undefined
            ? undefined
            : { chatUserId: loaded.value.evidence.input.actor.chatUserId },
          loaded.value.evidence?.receipt === undefined
            ? undefined
            : {
                chatUserId:
                  loaded.value.evidence.receipt.attribution.chatUserId,
                principalId:
                  loaded.value.evidence.receipt.attribution.principalId,
              },
          incoming,
        );
        if (
          merged === undefined ||
          subjectHasAll(loaded.value.evidence?.subject, incoming)
        ) {
          return { ok: true, value: undefined };
        }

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
                WHERE p=${WORK_PARTITION} AND destination=${destination} AND occurrence=${input.interactionId}`,
            );
            if (current === undefined) {
              return { ...unchanged, value: "done" as const };
            }
            if (
              current.arguments !== row.arguments ||
              current.receipt !== row.receipt
            ) {
              return { ...unchanged, value: "raced" as const };
            }
            const nextRev = Math.max(prevRev, purgedThrough(tx, objectId)) + 1;
            preparedEvidence = encodeEvidence(objectId, nextRev, {
              ...loaded.value.evidence,
              subject: merged,
            });
            if (settled === undefined) {
              tx.run(
                sql`UPDATE pending_delivery SET arguments=${serializeArguments({
                  ...args,
                  evidenceRev: nextRev,
                  evidenceDigest: preparedEvidence.digest,
                })} WHERE p=${WORK_PARTITION} AND delivery_id=${current.delivery_id}`,
              );
            } else {
              tx.run(
                sql`UPDATE pending_delivery SET receipt=${serializeSettled({
                  ...settled,
                  evidenceRev: nextRev,
                  evidenceDigest: preparedEvidence.digest,
                })} WHERE p=${WORK_PARTITION} AND delivery_id=${current.delivery_id}`,
              );
            }
            return { ...changed, value: "updated" as const };
          },
          { evidence: () => preparedEvidence },
        );
        if (!written.ok) return { ok: false, code: written.code };
        if (written.value === "raced") continue;
        if (written.value === "updated" && prevRev > 0) {
          const purged = await purgeActionEvidence(
            input.workspaceId,
            input.interactionId,
            prevRev,
          );
          if (!purged.ok) return purged;
        }
        return { ok: true, value: undefined };
      }
      return { ok: false, code: "hub-busy" };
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
      let incomingSubject: InteractionSubject | undefined;
      if (input.subject !== undefined) {
        incomingSubject = validateInteractionSubject(input.subject);
        if (incomingSubject === undefined) {
          return { ok: false, code: "invalid-receipt" };
        }
      }
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      const objectId = chatActionEvidenceObject(
        input.workspaceId,
        input.interactionId,
      );

      for (let attempt = 0; attempt < MAX_CONCURRENCY_RETRIES; attempt += 1) {
        if (!serving()) return { ok: false, code: "recovery-paused" };
        const row = readRawRow(destination, input.interactionId);
        if (row === undefined) return { ok: true, value: undefined };
        const args = parseJournalArguments(row.arguments);
        if (args === undefined) return { ok: false, code: "corrupt-journal" };
        const settled =
          row.receipt === null ? undefined : parseSettledMetadata(row.receipt);
        if (row.receipt !== null && settled === undefined) {
          return { ok: false, code: "corrupt-journal" };
        }
        if (settled?.status === "done") return { ok: true, value: undefined };
        if (settled?.status === "refused" && validated.status !== "done") {
          return { ok: true, value: undefined };
        }

        const prevRev = maxEvidenceRev(args, settled);
        const evRev =
          settled === undefined ? args.evidenceRev : settled.evidenceRev;
        const evDigest =
          settled === undefined ? args.evidenceDigest : settled.evidenceDigest;
        const loaded = await readEvidencePayload(
          input.workspaceId,
          input.interactionId,
          evRev,
          evDigest,
          settled?.status,
        );
        if (!loaded.ok) return loaded;

        const mergedSubject = mergeInteractionSubjects(
          loaded.value.evidence?.subject,
          loaded.value.evidence?.input === undefined
            ? undefined
            : { chatUserId: loaded.value.evidence.input.actor.chatUserId },
          incomingSubject,
          validated.status === "done"
            ? {
                chatUserId: validated.receipt.attribution.chatUserId,
                principalId: validated.receipt.attribution.principalId,
              }
            : undefined,
        );

        const nextEvidencePayload: StoredJournalEvidence = {
          ...(mergedSubject === undefined ? {} : { subject: mergedSubject }),
          ...(validated.status === "done"
            ? { receipt: validated.receipt }
            : {
                refusalCode: validated.refusalCode,
                refusalReason: validated.refusalReason,
              }),
        };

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
                WHERE p=${WORK_PARTITION} AND destination=${destination} AND occurrence=${input.interactionId}`,
            );
            if (current === undefined) {
              return { ...unchanged, value: "done" as const };
            }
            if (
              current.arguments !== row.arguments ||
              current.receipt !== row.receipt
            ) {
              return { ...unchanged, value: "raced" as const };
            }
            const nextRev = Math.max(prevRev, purgedThrough(tx, objectId)) + 1;
            preparedEvidence = encodeEvidence(
              objectId,
              nextRev,
              nextEvidencePayload,
            );
            // Strip evidence pointer from arguments; settled input is purged from recovery evidence below.
            const minimalArgs = serializeArguments({
              payloadDigest: args.payloadDigest,
              admittedAtMs: args.admittedAtMs,
              ackState: args.ackState,
              attempts: 0,
            });
            const settledMeta = serializeSettled({
              status: validated.status,
              evidenceRev: nextRev,
              evidenceDigest: preparedEvidence.digest,
            });
            tx.run(
              sql`UPDATE pending_delivery SET due_ms=NULL,arguments=${minimalArgs},receipt=${settledMeta}
                WHERE p=${WORK_PARTITION} AND delivery_id=${current.delivery_id}`,
            );
            return { ...changed, value: "settled" as const };
          },
          { evidence: () => preparedEvidence },
        );
        if (!written.ok) return { ok: false, code: written.code };
        if (written.value === "raced") continue;
        if (written.value === "settled" && prevRev > 0) {
          const purged = await purgeActionEvidence(
            input.workspaceId,
            input.interactionId,
            prevRev,
          );
          if (!purged.ok) return purged;
        }
        return { ok: true, value: undefined };
      }
      return { ok: false, code: "hub-busy" };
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
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      const dueFilter =
        input.dueBeforeMs === undefined
          ? sql`AND due_ms IS NOT NULL`
          : sql`AND due_ms IS NOT NULL AND due_ms<=${input.dueBeforeMs}`;
      const cursorFilter =
        input.after === undefined
          ? sql``
          : sql`AND (due_ms>${input.after.dueMs} OR (due_ms=${input.after.dueMs} AND occurrence>${input.after.interactionId}))`;
      const rows = readQuery(() =>
        read.all<{
          occurrence: string;
          due_ms: bigint;
          arguments: string;
          receipt: string | null;
        }>(
          sql`SELECT occurrence,due_ms,arguments,receipt FROM pending_delivery
            WHERE p=${WORK_PARTITION} AND destination=${destination} AND receipt IS NULL
              ${dueFilter} ${cursorFilter}
            ORDER BY due_ms ASC,occurrence ASC LIMIT ${bounded}`,
        ),
      );
      const pending: AdmittedInteraction[] = [];
      for (const row of rows) {
        const hydrated = await hydrateRow(
          input.workspaceId,
          row.occurrence,
          row.due_ms,
          row.arguments,
          row.receipt,
        );
        if (!hydrated.ok) return hydrated;
        if (hydrated.value.ackState !== "acked") continue;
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
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      const candidates = readQuery(() =>
        read.all<RawJournalRow>(
          sql`SELECT delivery_id,destination,occurrence,due_ms,arguments,receipt FROM pending_delivery
            WHERE p=${WORK_PARTITION} AND destination=${destination}
              AND receipt IS NOT NULL AND first_send<=${input.settledBeforeMs}
            ORDER BY first_send ASC,delivery_id ASC LIMIT ${bounded}`,
        ),
      );
      if (candidates.length === 0) return { ok: true, value: 0 };
      for (const row of candidates) {
        const args = parseJournalArguments(row.arguments);
        const settled =
          row.receipt === null ? undefined : parseSettledMetadata(row.receipt);
        const throughRev =
          args === undefined ? 0 : maxEvidenceRev(args, settled);
        if (throughRev > 0) {
          const purged = await purgeActionEvidence(
            input.workspaceId,
            row.occurrence,
            throughRev,
          );
          if (!purged.ok) return purged;
        }
      }
      const deliveryIds = candidates.map((row) => row.delivery_id);
      const written = await mutate(WORK_PARTITION, [], (tx) => {
        let deleted = 0;
        for (const deliveryId of deliveryIds) {
          const existing = first<{ delivery_id: string }>(
            tx,
            sql`SELECT delivery_id FROM pending_delivery
              WHERE p=${WORK_PARTITION} AND delivery_id=${deliveryId} AND receipt IS NOT NULL`,
          );
          if (existing === undefined) continue;
          tx.run(
            sql`DELETE FROM pending_delivery
              WHERE p=${WORK_PARTITION} AND delivery_id=${deliveryId} AND receipt IS NOT NULL`,
          );
          deleted += 1;
        }
        return deleted === 0
          ? { ...unchanged, value: 0 }
          : { ...changed, value: deleted };
      });
      if (!written.ok) return { ok: false, code: written.code };
      return { ok: true, value: written.value };
    },

    async eraseChatInteractionSubject(input: {
      readonly workspaceId?: string;
      readonly chatUserId?: string;
      readonly principalId?: string;
    }): Promise<ChatJournalResult<number>> {
      if (input.chatUserId === undefined && input.principalId === undefined) {
        return { ok: true, value: 0 };
      }
      if (!serving()) return { ok: false, code: "recovery-paused" };
      const rows = readQuery(() =>
        input.workspaceId === undefined
          ? read.all<RawJournalRow>(
              sql`SELECT delivery_id,destination,occurrence,due_ms,arguments,receipt FROM pending_delivery
                WHERE p=${WORK_PARTITION} AND destination LIKE ${`${ACTION_DESTINATION_PREFIX}%`}`,
            )
          : read.all<RawJournalRow>(
              sql`SELECT delivery_id,destination,occurrence,due_ms,arguments,receipt FROM pending_delivery
                WHERE p=${WORK_PARTITION} AND destination=${`${ACTION_DESTINATION_PREFIX}${input.workspaceId}`}`,
            ),
      );
      const matched: Array<{
        readonly deliveryId: string;
        readonly workspaceId: string;
        readonly interactionId: string;
        readonly throughRev: number;
      }> = [];
      for (const row of rows) {
        const workspaceId = row.destination.slice(
          ACTION_DESTINATION_PREFIX.length,
        );
        const args = parseJournalArguments(row.arguments);
        if (args === undefined) return { ok: false, code: "corrupt-journal" };
        const settled =
          row.receipt === null ? undefined : parseSettledMetadata(row.receipt);
        if (row.receipt !== null && settled === undefined) {
          return { ok: false, code: "corrupt-journal" };
        }
        const evRev =
          settled === undefined ? args.evidenceRev : settled.evidenceRev;
        const evDigest =
          settled === undefined ? args.evidenceDigest : settled.evidenceDigest;
        const loaded = await readEvidencePayload(
          workspaceId,
          row.occurrence,
          evRev,
          evDigest,
          settled?.status,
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
            throughRev: maxEvidenceRev(args, settled),
          });
        }
      }
      if (matched.length === 0) return { ok: true, value: 0 };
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
      const written = await mutate(WORK_PARTITION, [], (tx) => {
        let deleted = 0;
        for (const item of matched) {
          const existing = first<{ delivery_id: string }>(
            tx,
            sql`SELECT delivery_id FROM pending_delivery
              WHERE p=${WORK_PARTITION} AND delivery_id=${item.deliveryId}`,
          );
          if (existing === undefined) continue;
          tx.run(
            sql`DELETE FROM pending_delivery
              WHERE p=${WORK_PARTITION} AND delivery_id=${item.deliveryId}`,
          );
          deleted += 1;
        }
        return deleted === 0
          ? { ...unchanged, value: 0 }
          : { ...changed, value: deleted };
      });
      if (!written.ok) return { ok: false, code: written.code };
      return { ok: true, value: written.value };
    },
  };
}
