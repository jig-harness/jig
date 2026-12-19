// Scope: SQLite adapters for `ChatLinkStore` (stored in `event_record` under
// registered family `chat-link` in the `directory` partition) and
// `ChatInteractionJournal` (stored in `pending_delivery` in the `work`
// partition under a disjoint `slack-action:` destination prefix).
import type { Database } from "bun:sqlite";
import { failed, ok } from "../../core/outcome.ts";
import type {
  AdmitInteractionResult,
  AdmittedInteraction,
  BridgeFailureCode,
  ChatActionReceipt,
  ChatInteractionJournal,
} from "../../core/chat/bridge-types.ts";
import {
  chatLinkEntity,
  type ChatIdentityLink,
  type ChatLinkStore,
  validateChatLinkKey,
  validateUpsertChatLink,
} from "../../core/chat/links.ts";

const DIRECTORY_PARTITION = "directory";
const CHAT_LINK_FAMILY = "chat-link";
const WORK_PARTITION = "work";
const ACTION_DESTINATION_PREFIX = "slack-action:";

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const isString = (value: unknown): value is string => typeof value === "string";
const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const isSafeMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

function parseStoredLink(body: string): ChatIdentityLink | undefined {
  const parsed = parseJson(body);
  if (typeof parsed !== "object" || parsed === null) return undefined;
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

export function createSqliteChatLinkStore(database: Database): ChatLinkStore {
  return {
    findLink(key) {
      const checked = validateChatLinkKey(key);
      if (!checked.ok) return ok(undefined);
      try {
        const row = database
          .query<{ body: string }, [string, string, string]>(
            "SELECT body FROM event_record WHERE p = ? AND family = ? AND entity = ? ORDER BY revision DESC LIMIT 1",
          )
          .get(
            DIRECTORY_PARTITION,
            CHAT_LINK_FAMILY,
            chatLinkEntity(checked.value),
          );
        if (row === null) return ok(undefined);
        return ok(parseStoredLink(row.body));
      } catch {
        return failed("store-unavailable");
      }
    },

    upsertLink(input) {
      const checked = validateUpsertChatLink(input);
      if (!checked.ok) return checked;
      const link = checked.value;
      const entity = chatLinkEntity(link);
      try {
        database
          .transaction(() => {
            const latest = database
              .query<{ revision: number | bigint }, [string, string, string]>(
                "SELECT revision FROM event_record WHERE p = ? AND family = ? AND entity = ? ORDER BY revision DESC LIMIT 1",
              )
              .get(DIRECTORY_PARTITION, CHAT_LINK_FAMILY, entity);
            const nextRevision =
              latest === null ? 1 : Number(latest.revision) + 1;
            database.run(
              "INSERT INTO event_record (p, family, entity, revision, binding, occurred_ms, body) VALUES (?, ?, ?, ?, ?, ?, ?)",
              [
                DIRECTORY_PARTITION,
                CHAT_LINK_FAMILY,
                entity,
                nextRevision,
                link.principalId,
                link.linkedAtMs,
                JSON.stringify(link),
              ],
            );
          })
          .immediate();
        return ok(link);
      } catch {
        return failed("store-unavailable");
      }
    },

    revokeLink(input) {
      const checked = validateChatLinkKey(input);
      if (!checked.ok) return checked;
      if (!Number.isSafeInteger(input.revokedAtMs) || input.revokedAtMs < 0) {
        return failed("invalid-link");
      }
      const entity = chatLinkEntity(checked.value);
      try {
        const revoked = database
          .transaction((): boolean => {
            const latest = database
              .query<
                { revision: number | bigint; body: string },
                [string, string, string]
              >(
                "SELECT revision, body FROM event_record WHERE p = ? AND family = ? AND entity = ? ORDER BY revision DESC LIMIT 1",
              )
              .get(DIRECTORY_PARTITION, CHAT_LINK_FAMILY, entity);
            if (latest === null) return false;
            const current = parseStoredLink(latest.body);
            if (current === undefined) return false;
            const nextLink: ChatIdentityLink = {
              ...current,
              revokedAtMs: current.revokedAtMs ?? input.revokedAtMs,
            };
            const nextRevision = Number(latest.revision) + 1;
            database.run(
              "INSERT INTO event_record (p, family, entity, revision, binding, occurred_ms, body) VALUES (?, ?, ?, ?, ?, ?, ?)",
              [
                DIRECTORY_PARTITION,
                CHAT_LINK_FAMILY,
                entity,
                nextRevision,
                nextLink.principalId,
                input.revokedAtMs,
                JSON.stringify(nextLink),
              ],
            );
            return true;
          })
          .immediate();
        return ok(revoked);
      } catch {
        return failed("store-unavailable");
      }
    },
  };
}

interface StoredJournalArguments {
  readonly payloadDigest: string;
  readonly admittedAtMs: number;
}

interface StoredJournalReceipt {
  readonly status: "done" | "refused";
  readonly receipt?: ChatActionReceipt;
  readonly refusalCode?: BridgeFailureCode;
}

function parseJournalRow(
  workspaceId: string,
  interactionId: string,
  argsRaw: string,
  receiptRaw: string | null,
): AdmittedInteraction | undefined {
  const argsParsed = parseJson(argsRaw);
  if (typeof argsParsed !== "object" || argsParsed === null) return undefined;
  const args = argsParsed as Partial<StoredJournalArguments>;
  if (
    typeof args.payloadDigest !== "string" ||
    typeof args.admittedAtMs !== "number"
  ) {
    return undefined;
  }
  if (receiptRaw === null) {
    return {
      workspaceId,
      interactionId,
      payloadDigest: args.payloadDigest,
      status: "pending",
      admittedAtMs: args.admittedAtMs,
    };
  }
  const settledParsed = parseJson(receiptRaw);
  if (typeof settledParsed !== "object" || settledParsed === null) {
    return undefined;
  }
  const settled = settledParsed as Partial<StoredJournalReceipt>;
  if (settled.status !== "done" && settled.status !== "refused") {
    return undefined;
  }
  return {
    workspaceId,
    interactionId,
    payloadDigest: args.payloadDigest,
    status: settled.status,
    admittedAtMs: args.admittedAtMs,
    ...(settled.receipt === undefined ? {} : { receipt: settled.receipt }),
    ...(settled.refusalCode === undefined
      ? {}
      : { refusalCode: settled.refusalCode }),
  };
}

export function createSqliteInteractionJournal(
  database: Database,
): ChatInteractionJournal {
  return {
    admit(input) {
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      try {
        const result = database
          .transaction((): AdmitInteractionResult => {
            const existing = database
              .query<
                { arguments: string; receipt: string | null },
                [string, string, string]
              >(
                "SELECT arguments, receipt FROM pending_delivery WHERE p = ? AND destination = ? AND occurrence = ?",
              )
              .get(WORK_PARTITION, destination, input.interactionId);
            if (existing !== null) {
              const parsed = parseJournalRow(
                input.workspaceId,
                input.interactionId,
                existing.arguments,
                existing.receipt,
              );
              if (
                parsed === undefined ||
                parsed.payloadDigest !== input.payloadDigest
              ) {
                return { kind: "payload-mismatch" };
              }
              return { kind: "existing", record: parsed };
            }
            const args: StoredJournalArguments = {
              payloadDigest: input.payloadDigest,
              admittedAtMs: input.nowMs,
            };
            const deliveryId = `${destination}:${input.interactionId}`;
            database.run(
              "INSERT INTO pending_delivery (p, delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)",
              [
                WORK_PARTITION,
                deliveryId,
                input.interactionId,
                destination,
                input.nowMs,
                JSON.stringify(args),
              ],
            );
            return {
              kind: "admitted",
              record: {
                workspaceId: input.workspaceId,
                interactionId: input.interactionId,
                payloadDigest: input.payloadDigest,
                status: "pending",
                admittedAtMs: input.nowMs,
              },
            };
          })
          .immediate();
        return ok(result);
      } catch {
        return failed("store-unavailable");
      }
    },

    settle(input) {
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      const payload: StoredJournalReceipt = {
        status: input.status,
        ...(input.receipt === undefined ? {} : { receipt: input.receipt }),
        ...(input.refusalCode === undefined
          ? {}
          : { refusalCode: input.refusalCode }),
      };
      try {
        database.run(
          "UPDATE pending_delivery SET receipt = ? WHERE p = ? AND destination = ? AND occurrence = ?",
          [
            JSON.stringify(payload),
            WORK_PARTITION,
            destination,
            input.interactionId,
          ],
        );
        return ok(undefined);
      } catch {
        return failed("store-unavailable");
      }
    },
  };
}
