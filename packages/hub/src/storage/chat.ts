// Scope: recovery-logged, fenced storage operations for `chat-link` directory
// records (`event_record` in `directory`) and the Slack Socket Mode interaction
// journal (`pending_delivery` in `work` under `slack-action:`). Every mutation
// appends to the independent recovery log before committing locally, and link
// erasures write durable purge markers so restoring an older backup cannot
// revive an erased or revoked link.
import { sql } from "drizzle-orm/sql";
import type {
  AdmitInteractionResult,
  AdmittedInteraction,
  BridgeFailureCode,
  ChatActionReceipt,
  PersistedInteractionInput,
} from "../core/chat/bridge-types.ts";
import {
  validatePersistedInteractionInput,
  validateSettledJournalReceipt,
  validateSettleInput,
} from "../core/chat/bridge-validate.ts";
import {
  chatLinkEntity,
  type ChatIdentityLink,
  type ChatLinkKey,
  type RevokeChatLinkInput,
  type UpsertChatLinkInput,
  validateChatLinkKey,
  validateChatLinkPrincipal,
  validateUpsertChatLink,
} from "../core/chat/links.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import {
  changed,
  first,
  type Queries,
  readQuery,
  unchanged,
} from "./connection.ts";
import { purgedThrough } from "./purged.ts";
import type { RecoveryMutation, RecoveryPurge } from "./recovered.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

const DIRECTORY_PARTITION = "directory";
const CHAT_LINK_FAMILY = "chat-link";
const WORK_PARTITION = "work";
const ACTION_DESTINATION_PREFIX = "slack-action:";
const DEFAULT_SCAN_LIMIT = 100;
const MAX_SCAN_LIMIT = 500;

export type ChatStorageResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string };

const isString = (value: unknown): value is string => typeof value === "string";
const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const isSafeMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function chatLinkPurgeObject(entity: string): string {
  return `chat-link:${digestBytes(new TextEncoder().encode(entity))}`;
}

function parseStoredLink(body: string): ChatIdentityLink | undefined {
  const parsed = parseStoredJson(body);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const r = parsed as Record<string, unknown>;
  const stringsOk =
    isString(r.workspaceId) &&
    isNullableString(r.enterpriseId) &&
    isString(r.chatUserId) &&
    isString(r.forgeLogin) &&
    isString(r.principalId);
  const timesOk =
    isSafeMs(r.linkedAtMs) &&
    (r.revokedAtMs === null || isSafeMs(r.revokedAtMs));
  if (!stringsOk || !timesOk) return undefined;
  return {
    workspaceId: r.workspaceId as string,
    enterpriseId: r.enterpriseId as string | null,
    chatUserId: r.chatUserId as string,
    forgeLogin: r.forgeLogin as string,
    principalId: r.principalId as string,
    linkedAtMs: r.linkedAtMs as number,
    revokedAtMs: r.revokedAtMs as number | null,
  };
}

interface StoredJournalArguments {
  readonly payloadDigest: string;
  readonly admittedAtMs: number;
  readonly input?: PersistedInteractionInput;
}

function parseJournalArguments(
  workspaceId: string,
  interactionId: string,
  argsRaw: string,
): StoredJournalArguments | undefined {
  const parsed = parseStoredJson(argsRaw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const args = parsed as Record<string, unknown>;
  if (
    typeof args.payloadDigest !== "string" ||
    args.payloadDigest.length === 0 ||
    !isSafeMs(args.admittedAtMs)
  ) {
    return undefined;
  }
  if (args.input === undefined) {
    return {
      payloadDigest: args.payloadDigest,
      admittedAtMs: args.admittedAtMs,
    };
  }
  const validated = validatePersistedInteractionInput(
    args.input,
    workspaceId,
    interactionId,
  );
  if (validated === undefined) return undefined;
  return {
    payloadDigest: args.payloadDigest,
    admittedAtMs: args.admittedAtMs,
    input: validated,
  };
}

function parseJournalRow(
  workspaceId: string,
  interactionId: string,
  argsRaw: string,
  receiptRaw: string | null,
): AdmittedInteraction | undefined {
  const args = parseJournalArguments(workspaceId, interactionId, argsRaw);
  if (args === undefined) return undefined;
  if (receiptRaw === null) {
    return {
      workspaceId,
      interactionId,
      payloadDigest: args.payloadDigest,
      status: "pending",
      admittedAtMs: args.admittedAtMs,
      ...(args.input === undefined ? {} : { input: args.input }),
    };
  }
  const settledParsed = parseStoredJson(receiptRaw);
  const settled = validateSettledJournalReceipt(
    settledParsed,
    workspaceId,
    interactionId,
  );
  if (settled === undefined) return undefined;
  if (settled.status === "done") {
    return {
      workspaceId,
      interactionId,
      payloadDigest: args.payloadDigest,
      status: "done",
      admittedAtMs: args.admittedAtMs,
      receipt: settled.receipt,
    };
  }
  return {
    workspaceId,
    interactionId,
    payloadDigest: args.payloadDigest,
    status: "refused",
    admittedAtMs: args.admittedAtMs,
    refusalCode: settled.refusalCode,
    refusalReason: settled.refusalReason,
  };
}

function clampLimit(limit: number | undefined): number {
  const raw = limit ?? DEFAULT_SCAN_LIMIT;
  if (!Number.isSafeInteger(raw) || raw <= 0) return 0;
  return Math.min(raw, MAX_SCAN_LIMIT);
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pendingActorMatches(
  argsRaw: string,
  chatUserId: string | undefined,
): boolean {
  if (chatUserId === undefined) return false;
  const input = asObject(asObject(parseStoredJson(argsRaw))?.input);
  const actor = asObject(input?.actor);
  return actor?.chatUserId === chatUserId;
}

function settledAttributionMatches(
  receiptRaw: string | null,
  chatUserId: string | undefined,
  principalId: string | undefined,
): boolean {
  if (receiptRaw === null) return false;
  const outer = asObject(asObject(parseStoredJson(receiptRaw))?.receipt);
  const attr = asObject(outer?.attribution);
  if (attr === undefined) return false;
  return (
    (chatUserId !== undefined && attr.chatUserId === chatUserId) ||
    (principalId !== undefined && attr.principalId === principalId)
  );
}

function rowMatchesSubject(
  argsRaw: string,
  receiptRaw: string | null,
  chatUserId: string | undefined,
  principalId: string | undefined,
): boolean {
  return (
    pendingActorMatches(argsRaw, chatUserId) ||
    settledAttributionMatches(receiptRaw, chatUserId, principalId)
  );
}

export function chatOperations(
  mutate: RecoveryMutation,
  read: Queries,
  purge: RecoveryPurge,
  serving: () => boolean,
) {
  function latestVisibleLink(
    db: Queries,
    entity: string,
  ):
    | {
        readonly ok: true;
        readonly link?: ChatIdentityLink;
        readonly revision: number;
      }
    | { readonly ok: false; readonly code: "corrupt-link" } {
    const purged = purgedThrough(db, chatLinkPurgeObject(entity));
    const row = first<{ revision: bigint; body: string }>(
      db,
      sql`SELECT revision,body FROM event_record
        WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY} AND entity=${entity}
        ORDER BY revision DESC LIMIT 1`,
    );
    if (!row) return { ok: true, revision: purged };
    const revision = Number(row.revision);
    if (revision <= purged) return { ok: true, revision: purged };
    const parsed = parseStoredLink(row.body);
    if (parsed === undefined) return { ok: false, code: "corrupt-link" };
    return { ok: true, link: parsed, revision };
  }

  async function eraseEntity(
    entity: string,
  ): Promise<ChatStorageResult<boolean>> {
    if (!serving()) return { ok: false, code: "recovery-paused" };
    const purgeId = chatLinkPurgeObject(entity);
    const maxRow = readQuery(() =>
      first<{ max_rev: bigint | null }>(
        read,
        sql`SELECT MAX(revision) AS max_rev FROM event_record
          WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY} AND entity=${entity}`,
      ),
    );
    const maxRev =
      maxRow?.max_rev === null || maxRow?.max_rev === undefined
        ? 0
        : Number(maxRow.max_rev);
    if (maxRev === 0) return { ok: true, value: false };
    const purged = await purge(
      { objectId: purgeId, throughRevision: maxRev },
      () => undefined,
    );
    if (!purged.ok) return { ok: false, code: purged.code };
    const removed = await mutate(DIRECTORY_PARTITION, [], (tx) => {
      const existing = first<{ count: bigint }>(
        tx,
        sql`SELECT COUNT(*) AS count FROM event_record
          WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY}
            AND entity=${entity} AND revision<=${maxRev}`,
      );
      if (!existing || existing.count === 0n) {
        return { ...unchanged, value: false };
      }
      tx.run(
        sql`DELETE FROM event_record
          WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY}
            AND entity=${entity} AND revision<=${maxRev}`,
      );
      return { ...changed, value: true };
    });
    if (!removed.ok) return { ok: false, code: removed.code };
    return { ok: true, value: removed.value };
  }

  return {
    findChatLink(
      key: ChatLinkKey,
    ): ChatStorageResult<ChatIdentityLink | undefined> {
      const checked = validateChatLinkKey(key);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      if (!serving()) return { ok: false, code: "recovery-paused" };
      const entity = chatLinkEntity(checked.value);
      const found = readQuery(() => latestVisibleLink(read, entity));
      if (!found.ok) return found;
      return { ok: true, value: found.link };
    },

    async upsertChatLink(
      input: UpsertChatLinkInput,
    ): Promise<ChatStorageResult<ChatIdentityLink>> {
      const checked = validateUpsertChatLink(input);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      const link = checked.value;
      const entity = chatLinkEntity(link);
      const purgeId = chatLinkPurgeObject(entity);
      const written = await mutate(DIRECTORY_PARTITION, [], (tx) => {
        const latest = first<{ revision: bigint }>(
          tx,
          sql`SELECT revision FROM event_record
            WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY} AND entity=${entity}
            ORDER BY revision DESC LIMIT 1`,
        );
        const floor = Math.max(
          latest ? Number(latest.revision) : 0,
          purgedThrough(tx, purgeId),
        );
        const nextRevision = floor + 1;
        tx.run(
          sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
            VALUES (${DIRECTORY_PARTITION},${CHAT_LINK_FAMILY},${entity},${nextRevision},${link.principalId},${link.linkedAtMs},${canonicalJson({ ...link })})`,
        );
        return { ...changed, value: link };
      });
      if (!written.ok) return { ok: false, code: written.code };
      return { ok: true, value: written.value };
    },

    async revokeChatLink(
      input: RevokeChatLinkInput,
    ): Promise<ChatStorageResult<boolean>> {
      const checked = validateChatLinkKey(input);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      if (!isSafeMs(input.revokedAtMs)) {
        return { ok: false, code: "invalid-link" };
      }
      const entity = chatLinkEntity(checked.value);
      const written = await mutate(DIRECTORY_PARTITION, [], (tx) => {
        const latest = latestVisibleLink(tx, entity);
        if (!latest.ok) {
          return { ...unchanged, value: latest };
        }
        if (latest.link === undefined) {
          return {
            ...unchanged,
            value: { ok: true as const, value: false },
          };
        }
        const nextLink: ChatIdentityLink = {
          ...latest.link,
          revokedAtMs: latest.link.revokedAtMs ?? input.revokedAtMs,
        };
        const nextRevision = latest.revision + 1;
        tx.run(
          sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
            VALUES (${DIRECTORY_PARTITION},${CHAT_LINK_FAMILY},${entity},${nextRevision},${nextLink.principalId},${input.revokedAtMs},${canonicalJson({ ...nextLink })})`,
        );
        return {
          ...changed,
          value: { ok: true as const, value: true },
        };
      });
      if (!written.ok) return { ok: false, code: written.code };
      return written.value;
    },

    async eraseChatLink(key: ChatLinkKey): Promise<ChatStorageResult<boolean>> {
      const checked = validateChatLinkKey(key);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      return eraseEntity(chatLinkEntity(checked.value));
    },

    async eraseChatPrincipal(
      principalId: string,
    ): Promise<ChatStorageResult<number>> {
      const checked = validateChatLinkPrincipal(principalId);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      if (!serving()) return { ok: false, code: "recovery-paused" };
      const entities = readQuery(() =>
        read
          .all<{ entity: string }>(
            sql`SELECT DISTINCT entity FROM event_record
              WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY} AND binding=${checked.value}
              ORDER BY entity`,
          )
          .map((row) => row.entity),
      );
      let erased = 0;
      for (const entity of entities) {
        const result = await eraseEntity(entity);
        if (!result.ok) return result;
        if (result.value) erased += 1;
      }
      return { ok: true, value: erased };
    },

    async admitChatInteraction(input: {
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly payloadDigest: string;
      readonly nowMs: number;
      readonly input?: PersistedInteractionInput;
    }): Promise<ChatStorageResult<AdmitInteractionResult>> {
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
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      const written = await mutate(WORK_PARTITION, [], (tx) => {
        const existing = first<{ arguments: string; receipt: string | null }>(
          tx,
          sql`SELECT arguments,receipt FROM pending_delivery
            WHERE p=${WORK_PARTITION} AND destination=${destination} AND occurrence=${input.interactionId}`,
        );
        if (existing !== undefined) {
          const parsed = parseJournalRow(
            input.workspaceId,
            input.interactionId,
            existing.arguments,
            existing.receipt,
          );
          if (parsed === undefined) {
            return {
              ...unchanged,
              value: { ok: false as const, code: "corrupt-journal" },
            };
          }
          if (parsed.payloadDigest !== input.payloadDigest) {
            return {
              ...unchanged,
              value: {
                ok: true as const,
                value: { kind: "payload-mismatch" } as AdmitInteractionResult,
              },
            };
          }
          return {
            ...unchanged,
            value: {
              ok: true as const,
              value: {
                kind: "existing",
                record: parsed,
              } as AdmitInteractionResult,
            },
          };
        }
        const args: StoredJournalArguments = {
          payloadDigest: input.payloadDigest,
          admittedAtMs: input.nowMs,
          ...(validatedInput === undefined ? {} : { input: validatedInput }),
        };
        const deliveryId = `${destination}:${input.interactionId}`;
        tx.run(
          sql`INSERT INTO pending_delivery (p,delivery_id,occurrence,destination,first_send,due_ms,arguments,receipt)
            VALUES (${WORK_PARTITION},${deliveryId},${input.interactionId},${destination},${input.nowMs},NULL,${canonicalJson({ ...args })},NULL)`,
        );
        return {
          ...changed,
          value: {
            ok: true as const,
            value: {
              kind: "admitted",
              record: {
                workspaceId: input.workspaceId,
                interactionId: input.interactionId,
                payloadDigest: input.payloadDigest,
                status: "pending",
                admittedAtMs: input.nowMs,
                ...(validatedInput === undefined
                  ? {}
                  : { input: validatedInput }),
              },
            } as AdmitInteractionResult,
          },
        };
      });
      if (!written.ok) return { ok: false, code: written.code };
      return written.value;
    },

    async settleChatInteraction(input: {
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly status: "done" | "refused";
      readonly receipt?: ChatActionReceipt;
      readonly refusalCode?: BridgeFailureCode;
      readonly refusalReason?: string;
    }): Promise<ChatStorageResult<void>> {
      const validated = validateSettleInput(input);
      if (validated === undefined) {
        return { ok: false, code: "invalid-receipt" };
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
        if (existing === undefined) {
          return {
            ...unchanged,
            value: { ok: true as const, value: undefined },
          };
        }
        const parsed = parseJournalRow(
          input.workspaceId,
          input.interactionId,
          existing.arguments,
          existing.receipt,
        );
        if (parsed === undefined) {
          return {
            ...unchanged,
            value: { ok: false as const, code: "corrupt-journal" },
          };
        }
        if (parsed.status === "done") {
          return {
            ...unchanged,
            value: { ok: true as const, value: undefined },
          };
        }
        if (parsed.status === "refused" && validated.status !== "done") {
          return {
            ...unchanged,
            value: { ok: true as const, value: undefined },
          };
        }
        // Clear persisted pending input upon settlement to minimize retained personal/free-text data.
        const minimalArgs = canonicalJson({
          payloadDigest: parsed.payloadDigest,
          admittedAtMs: parsed.admittedAtMs,
        });
        tx.run(
          sql`UPDATE pending_delivery SET arguments=${minimalArgs},receipt=${canonicalJson({ ...validated })}
            WHERE p=${WORK_PARTITION} AND delivery_id=${existing.delivery_id}`,
        );
        return { ...changed, value: { ok: true as const, value: undefined } };
      });
      if (!written.ok) return { ok: false, code: written.code };
      return written.value;
    },

    listPendingChatInteractions(input: {
      readonly workspaceId: string;
      readonly limit?: number;
    }): ChatStorageResult<readonly AdmittedInteraction[]> {
      if (!serving()) return { ok: false, code: "recovery-paused" };
      const bounded = clampLimit(input.limit);
      if (bounded === 0) return { ok: true, value: [] };
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      const rows = readQuery(() =>
        read.all<{
          occurrence: string;
          arguments: string;
          receipt: string | null;
        }>(
          sql`SELECT occurrence,arguments,receipt FROM pending_delivery
            WHERE p=${WORK_PARTITION} AND destination=${destination} AND receipt IS NULL
            ORDER BY first_send ASC,delivery_id ASC LIMIT ${bounded}`,
        ),
      );
      const pending: AdmittedInteraction[] = [];
      for (const row of rows) {
        const parsed = parseJournalRow(
          input.workspaceId,
          row.occurrence,
          row.arguments,
          row.receipt,
        );
        if (parsed === undefined) {
          return { ok: false, code: "corrupt-journal" };
        }
        pending.push(parsed);
      }
      return { ok: true, value: pending };
    },

    async pruneSettledChatInteractions(input: {
      readonly workspaceId: string;
      readonly settledBeforeMs: number;
      readonly limit?: number;
    }): Promise<ChatStorageResult<number>> {
      if (!isSafeMs(input.settledBeforeMs)) {
        return { ok: false, code: "invalid-input" };
      }
      const bounded = clampLimit(input.limit ?? MAX_SCAN_LIMIT);
      if (bounded === 0) return { ok: true, value: 0 };
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      const written = await mutate(WORK_PARTITION, [], (tx) => {
        const rows = tx.all<{ delivery_id: string }>(
          sql`SELECT delivery_id FROM pending_delivery
            WHERE p=${WORK_PARTITION} AND destination=${destination}
              AND receipt IS NOT NULL AND first_send<=${input.settledBeforeMs}
            ORDER BY first_send ASC,delivery_id ASC LIMIT ${bounded}`,
        );
        if (rows.length === 0) return { ...unchanged, value: 0 };
        for (const row of rows) {
          tx.run(
            sql`DELETE FROM pending_delivery
              WHERE p=${WORK_PARTITION} AND delivery_id=${row.delivery_id}`,
          );
        }
        return { ...changed, value: rows.length };
      });
      if (!written.ok) return { ok: false, code: written.code };
      return { ok: true, value: written.value };
    },

    async eraseChatInteractionSubject(input: {
      readonly workspaceId?: string;
      readonly chatUserId?: string;
      readonly principalId?: string;
    }): Promise<ChatStorageResult<number>> {
      if (input.chatUserId === undefined && input.principalId === undefined) {
        return { ok: true, value: 0 };
      }
      const written = await mutate(WORK_PARTITION, [], (tx) => {
        const rows =
          input.workspaceId === undefined
            ? tx.all<{
                delivery_id: string;
                arguments: string;
                receipt: string | null;
              }>(
                sql`SELECT delivery_id,arguments,receipt FROM pending_delivery
                  WHERE p=${WORK_PARTITION} AND destination LIKE ${`${ACTION_DESTINATION_PREFIX}%`}`,
              )
            : tx.all<{
                delivery_id: string;
                arguments: string;
                receipt: string | null;
              }>(
                sql`SELECT delivery_id,arguments,receipt FROM pending_delivery
                  WHERE p=${WORK_PARTITION} AND destination=${`${ACTION_DESTINATION_PREFIX}${input.workspaceId}`}`,
              );
        const toDelete = rows
          .filter((row) =>
            rowMatchesSubject(
              row.arguments,
              row.receipt,
              input.chatUserId,
              input.principalId,
            ),
          )
          .map((row) => row.delivery_id);
        if (toDelete.length === 0) return { ...unchanged, value: 0 };
        for (const deliveryId of toDelete) {
          tx.run(
            sql`DELETE FROM pending_delivery
              WHERE p=${WORK_PARTITION} AND delivery_id=${deliveryId}`,
          );
        }
        return { ...changed, value: toDelete.length };
      });
      if (!written.ok) return { ok: false, code: written.code };
      return { ok: true, value: written.value };
    },
  };
}
