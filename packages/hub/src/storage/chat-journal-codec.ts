// Scope: pure codecs and subject helpers for the Slack Socket Mode interaction
// journal (`chat-journal.ts`). Keeps non-personal metadata separate from
// erasable `recovery_evidence` payloads holding input, receipts, refusal
// reasons, and the minimal subject association.
import type {
  BridgeFailureCode,
  ChatActionReceipt,
  InteractionAckState,
  InteractionSubject,
  PersistedInteractionInput,
} from "../core/chat/bridge-types.ts";
import {
  validateInteractionSubject,
  validatePersistedInteractionInput,
  validateSettledJournalReceipt,
} from "../core/chat/bridge-validate.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import type { RecoveryEvidence } from "../recovery-log/port.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

export const DEFAULT_SCAN_LIMIT = 100;
export const MAX_SCAN_LIMIT = 500;

export const isSafeMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isPositiveInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function chatActionEvidenceObject(
  workspaceId: string,
  interactionId: string,
): string {
  const encoded = new TextEncoder().encode(
    canonicalJson([workspaceId, interactionId]),
  );
  return `chat-action:${digestBytes(encoded)}`;
}

export interface StoredJournalArguments {
  readonly payloadDigest: string;
  readonly admittedAtMs: number;
  readonly ackState: InteractionAckState;
  readonly attempts: number;
  readonly evidenceRev?: number;
  readonly evidenceDigest?: string;
}

export interface StoredSettledMetadata {
  readonly status: "done" | "refused";
  readonly evidenceRev?: number;
  readonly evidenceDigest?: string;
}

export interface StoredJournalEvidence {
  readonly subject?: InteractionSubject;
  readonly input?: PersistedInteractionInput;
  readonly receipt?: ChatActionReceipt;
  readonly refusalCode?: BridgeFailureCode;
  readonly refusalReason?: string;
}

function parseEvidencePointer(
  record: Record<string, unknown>,
):
  | { readonly ok: true; readonly rev?: number; readonly digest?: string }
  | { readonly ok: false } {
  const hasRev = record.evidenceRev !== undefined;
  const hasDigest = record.evidenceDigest !== undefined;
  if (!hasRev && !hasDigest) return { ok: true };
  if (
    !hasRev ||
    !hasDigest ||
    !isPositiveInt(record.evidenceRev) ||
    typeof record.evidenceDigest !== "string" ||
    record.evidenceDigest.length === 0
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    rev: record.evidenceRev,
    digest: record.evidenceDigest,
  };
}

export function parseJournalArguments(
  argsRaw: string,
): StoredJournalArguments | undefined {
  const args = asObject(parseStoredJson(argsRaw));
  if (args === undefined) return undefined;
  if (
    typeof args.payloadDigest !== "string" ||
    args.payloadDigest.length === 0 ||
    !isSafeMs(args.admittedAtMs)
  ) {
    return undefined;
  }
  const ackState = args.ackState;
  if (ackState !== "unacked" && ackState !== "acked") return undefined;
  const attempts = args.attempts ?? 0;
  if (!isNonNegativeInt(attempts)) return undefined;
  const pointer = parseEvidencePointer(args);
  if (!pointer.ok) return undefined;
  return {
    payloadDigest: args.payloadDigest,
    admittedAtMs: args.admittedAtMs,
    ackState,
    attempts,
    ...(pointer.rev === undefined
      ? {}
      : { evidenceRev: pointer.rev, evidenceDigest: pointer.digest }),
  };
}

export function parseSettledMetadata(
  receiptRaw: string,
): StoredSettledMetadata | undefined {
  const parsed = asObject(parseStoredJson(receiptRaw));
  if (parsed === undefined) return undefined;
  if (parsed.status !== "done" && parsed.status !== "refused") return undefined;
  const pointer = parseEvidencePointer(parsed);
  if (!pointer.ok) return undefined;
  return {
    status: parsed.status,
    ...(pointer.rev === undefined
      ? {}
      : { evidenceRev: pointer.rev, evidenceDigest: pointer.digest }),
  };
}

export function encodeEvidence(
  objectId: string,
  revision: number,
  payload: StoredJournalEvidence,
): RecoveryEvidence {
  const bytes = new TextEncoder().encode(canonicalJson({ ...payload }));
  return {
    objectId,
    revision,
    digest: digestBytes(bytes),
    bytes,
  };
}

export function serializeArguments(args: StoredJournalArguments): string {
  return canonicalJson({
    payloadDigest: args.payloadDigest,
    admittedAtMs: args.admittedAtMs,
    ackState: args.ackState,
    ...(args.attempts > 0 ? { attempts: args.attempts } : {}),
    ...(args.evidenceRev === undefined
      ? {}
      : {
          evidenceRev: args.evidenceRev,
          evidenceDigest: args.evidenceDigest,
        }),
  });
}

export function serializeSettled(meta: StoredSettledMetadata): string {
  return canonicalJson({
    status: meta.status,
    ...(meta.evidenceRev === undefined
      ? {}
      : {
          evidenceRev: meta.evidenceRev,
          evidenceDigest: meta.evidenceDigest,
        }),
  });
}

export function parseEvidenceBytes(
  bytes: Uint8Array,
  workspaceId: string,
  interactionId: string,
  settledStatus: "done" | "refused" | undefined,
): StoredJournalEvidence | undefined {
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
  const fields = asObject(parseStoredJson(decoded));
  if (fields === undefined) return undefined;
  const subject =
    fields.subject === undefined
      ? undefined
      : validateInteractionSubject(fields.subject);
  if (fields.subject !== undefined && subject === undefined) return undefined;
  if (settledStatus === undefined) {
    const input =
      fields.input === undefined
        ? undefined
        : validatePersistedInteractionInput(
            fields.input,
            workspaceId,
            interactionId,
          );
    if (fields.input !== undefined && input === undefined) return undefined;
    return {
      ...(subject === undefined ? {} : { subject }),
      ...(input === undefined ? {} : { input }),
    };
  }
  const settled = validateSettledJournalReceipt(
    {
      status: settledStatus,
      ...(fields.receipt === undefined ? {} : { receipt: fields.receipt }),
      ...(fields.refusalCode === undefined
        ? {}
        : { refusalCode: fields.refusalCode }),
      ...(fields.refusalReason === undefined
        ? {}
        : { refusalReason: fields.refusalReason }),
    },
    workspaceId,
    interactionId,
  );
  if (settled === undefined) return undefined;
  return {
    ...(subject === undefined ? {} : { subject }),
    ...(settled.status === "done"
      ? { receipt: settled.receipt }
      : {
          refusalCode: settled.refusalCode,
          refusalReason: settled.refusalReason,
        }),
  };
}

export function clampLimit(limit: number | undefined): number {
  const raw = limit ?? DEFAULT_SCAN_LIMIT;
  if (!Number.isSafeInteger(raw) || raw <= 0) return 0;
  return Math.min(raw, MAX_SCAN_LIMIT);
}

export function evidenceMatchesSubject(
  evidence: StoredJournalEvidence | undefined,
  chatUserId: string | undefined,
  principalId: string | undefined,
): boolean {
  if (evidence === undefined) return false;
  const matchUser =
    chatUserId !== undefined &&
    (evidence.subject?.chatUserId === chatUserId ||
      evidence.input?.actor.chatUserId === chatUserId ||
      evidence.receipt?.attribution.chatUserId === chatUserId);
  const matchPrincipal =
    principalId !== undefined &&
    (evidence.subject?.principalId === principalId ||
      evidence.receipt?.attribution.principalId === principalId);
  return matchUser || matchPrincipal;
}

export function subjectHasAll(
  current: InteractionSubject | undefined,
  incoming: InteractionSubject,
): boolean {
  if (
    incoming.chatUserId !== undefined &&
    current?.chatUserId !== incoming.chatUserId
  ) {
    return false;
  }
  if (
    incoming.principalId !== undefined &&
    current?.principalId !== incoming.principalId
  ) {
    return false;
  }
  return true;
}

export function maxEvidenceRev(
  args: StoredJournalArguments,
  settled: StoredSettledMetadata | undefined,
): number {
  return Math.max(args.evidenceRev ?? 0, settled?.evidenceRev ?? 0);
}
