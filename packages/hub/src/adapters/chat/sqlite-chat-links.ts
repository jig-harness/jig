// Scope: SQLite adapters for `ChatLinkStore` (stored in `event_record` under
// registered family `chat-link` in the `directory` partition) and
// `ChatInteractionJournal` (stored in `pending_delivery` in the `work`
// partition under a disjoint `slack-action:` destination prefix).
import { isJsonObject } from "@jig/protocol/bindings/cli";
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
const WORK_KINDS: ReadonlySet<string> = new Set([
  "work.retry",
  "work.hold",
  "work.release",
  "work.stop",
]);
const DATABASE_CODES = new Set([
  "SQLITE_BUSY",
  "SQLITE_CONSTRAINT",
  "SQLITE_CORRUPT",
  "SQLITE_FULL",
  "SQLITE_IOERR",
  "SQLITE_LOCKED",
  "SQLITE_NOMEM",
  "SQLITE_PROTOCOL",
  "SQLITE_READONLY",
]);

export interface SqliteChatStoreOptions {
  readonly onDiagnostic?: (event: {
    readonly phase: string;
    readonly code: string;
  }) => void;
}

function reportDiagnostic(
  report: SqliteChatStoreOptions["onDiagnostic"],
  phase: string,
  code: string,
): void {
  try {
    report?.({ phase, code });
  } catch {
    // Diagnostics never alter store outcomes.
  }
}

function databaseCode(error: unknown): string {
  const code =
    error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && DATABASE_CODES.has(code)
    ? code
    : "unexpected-exception";
}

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

type RevokeTxnResult =
  | { readonly ok: true; readonly revoked: boolean }
  | { readonly ok: false; readonly code: "corrupt-link" };

export function createSqliteChatLinkStore(
  database: Database,
  options: SqliteChatStoreOptions = {},
): ChatLinkStore {
  return {
    findLink(key) {
      const checked = validateChatLinkKey(key);
      if (!checked.ok) return checked;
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
        const parsed = parseStoredLink(row.body);
        if (parsed === undefined) {
          reportDiagnostic(options.onDiagnostic, "findLink", "corrupt-link");
          return failed("store-unavailable");
        }
        return ok(parsed);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "findLink", databaseCode(error));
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
      } catch (error) {
        reportDiagnostic(
          options.onDiagnostic,
          "upsertLink",
          databaseCode(error),
        );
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
        const result = database
          .transaction((): RevokeTxnResult => {
            const latest = database
              .query<
                { revision: number | bigint; body: string },
                [string, string, string]
              >(
                "SELECT revision, body FROM event_record WHERE p = ? AND family = ? AND entity = ? ORDER BY revision DESC LIMIT 1",
              )
              .get(DIRECTORY_PARTITION, CHAT_LINK_FAMILY, entity);
            if (latest === null) return { ok: true, revoked: false };
            const current = parseStoredLink(latest.body);
            if (current === undefined) {
              return { ok: false, code: "corrupt-link" };
            }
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
            return { ok: true, revoked: true };
          })
          .immediate();
        if (!result.ok) {
          reportDiagnostic(options.onDiagnostic, "revokeLink", result.code);
          return failed("store-unavailable");
        }
        return ok(result.revoked);
      } catch (error) {
        reportDiagnostic(
          options.onDiagnostic,
          "revokeLink",
          databaseCode(error),
        );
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
  readonly refusalReason?: string;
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
  if (!settledShapeValid(settled)) return undefined;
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
    ...(typeof settled.refusalReason === "string"
      ? { refusalReason: settled.refusalReason }
      : {}),
  };
}

/** A settled row must carry the whole status-specific shape; anything else fails closed. */
function settledShapeValid(settled: Partial<StoredJournalReceipt>): boolean {
  if (settled.status === "refused") {
    return (
      typeof settled.refusalCode === "string" &&
      typeof settled.refusalReason === "string"
    );
  }
  const receipt: unknown = settled.receipt;
  return (
    isJsonObject(receipt) &&
    (receipt.kind === "decision-answer" ||
      (receipt.kind === "work-request" &&
        typeof receipt.requestKind === "string" &&
        WORK_KINDS.has(receipt.requestKind))) &&
    typeof receipt.idempotencyKey === "string" &&
    isJsonObject(receipt.receipt) &&
    typeof receipt.receipt.requestId === "string" &&
    isJsonObject(receipt.attribution) &&
    typeof receipt.attribution.principalId === "string"
  );
}

type AdmitTxnResult =
  | { readonly ok: true; readonly value: AdmitInteractionResult }
  | { readonly ok: false; readonly code: "corrupt-journal" };

export function createSqliteInteractionJournal(
  database: Database,
  options: SqliteChatStoreOptions = {},
): ChatInteractionJournal {
  return {
    admit(input) {
      const destination = `${ACTION_DESTINATION_PREFIX}${input.workspaceId}`;
      try {
        const result = database
          .transaction((): AdmitTxnResult => {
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
              if (parsed === undefined) {
                return { ok: false, code: "corrupt-journal" };
              }
              if (parsed.payloadDigest !== input.payloadDigest) {
                return { ok: true, value: { kind: "payload-mismatch" } };
              }
              return { ok: true, value: { kind: "existing", record: parsed } };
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
              ok: true,
              value: {
                kind: "admitted",
                record: {
                  workspaceId: input.workspaceId,
                  interactionId: input.interactionId,
                  payloadDigest: input.payloadDigest,
                  status: "pending",
                  admittedAtMs: input.nowMs,
                },
              },
            };
          })
          .immediate();
        if (!result.ok) {
          reportDiagnostic(options.onDiagnostic, "admit", result.code);
          return failed("store-unavailable");
        }
        return ok(result.value);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "admit", databaseCode(error));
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
        ...(input.refusalReason === undefined
          ? {}
          : { refusalReason: input.refusalReason }),
      };
      try {
        database.run(
          "UPDATE pending_delivery SET receipt = ? WHERE p = ? AND destination = ? AND occurrence = ? AND (receipt IS NULL OR (? = 'done' AND json_extract(receipt, '$.status') = 'refused'))",
          [
            JSON.stringify(payload),
            WORK_PARTITION,
            destination,
            input.interactionId,
            input.status,
          ],
        );
        return ok(undefined);
      } catch (error) {
        reportDiagnostic(options.onDiagnostic, "settle", databaseCode(error));
        return failed("store-unavailable");
      }
    },
  };
}
