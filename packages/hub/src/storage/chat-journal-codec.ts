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

const DEFAULT_SCAN_LIMIT = 100;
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
  /** Validated inline payload from a legacy `main`-format row without evidence pointers. */
  readonly legacyEvidence?: StoredJournalEvidence;
}

export function isRecoverableAckState(
  state: InteractionAckState | undefined,
): boolean {
  return state === "acked" || state === "acking";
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
  const isLegacy =
    args.ackState === undefined &&
    args.attempts === undefined &&
    args.evidenceRev === undefined &&
    args.evidenceDigest === undefined;
  if (isLegacy) {
    return {
      payloadDigest: args.payloadDigest,
      admittedAtMs: args.admittedAtMs,
      ackState: "unacked",
      attempts: 0,
    };
  }
  const ackState = args.ackState;
  if (ackState !== "unacked" && ackState !== "acking" && ackState !== "acked") {
    return undefined;
  }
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
  workspaceId?: string,
  interactionId?: string,
): StoredSettledMetadata | undefined {
  const parsed = asObject(parseStoredJson(receiptRaw));
  if (parsed === undefined) return undefined;
  if (parsed.status !== "done" && parsed.status !== "refused") return undefined;
  const pointer = parseEvidencePointer(parsed);
  if (!pointer.ok) return undefined;
  if (pointer.rev !== undefined && pointer.digest !== undefined) {
    return {
      status: parsed.status,
      evidenceRev: pointer.rev,
      evidenceDigest: pointer.digest,
    };
  }
  const hasInline =
    parsed.receipt !== undefined ||
    parsed.refusalCode !== undefined ||
    parsed.refusalReason !== undefined;
  if (!hasInline) {
    return { status: parsed.status };
  }
  if (workspaceId === undefined || interactionId === undefined) {
    return { status: parsed.status };
  }
  const validated = validateSettledJournalReceipt(
    parsed,
    workspaceId,
    interactionId,
  );
  if (validated === undefined) return undefined;
  return {
    status: validated.status,
    legacyEvidence:
      validated.status === "done"
        ? { receipt: validated.receipt }
        : {
            refusalCode: validated.refusalCode,
            refusalReason: validated.refusalReason,
          },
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

function decodeStrictUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

function parsePendingEvidence(
  fields: Record<string, unknown>,
  subject: InteractionSubject | undefined,
  workspaceId: string,
  interactionId: string,
): StoredJournalEvidence | undefined {
  if (fields.input === undefined) {
    return subject === undefined ? {} : { subject };
  }
  const input = validatePersistedInteractionInput(
    fields.input,
    workspaceId,
    interactionId,
  );
  if (input === undefined) return undefined;
  return { ...(subject === undefined ? {} : { subject }), input };
}

function parseSettledEvidence(
  fields: Record<string, unknown>,
  subject: InteractionSubject | undefined,
  workspaceId: string,
  interactionId: string,
  settledStatus: "done" | "refused",
): StoredJournalEvidence | undefined {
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

export function parseEvidenceBytes(
  bytes: Uint8Array,
  workspaceId: string,
  interactionId: string,
  settledStatus: "done" | "refused" | undefined,
): StoredJournalEvidence | undefined {
  const decoded = decodeStrictUtf8(bytes);
  if (decoded === undefined) return undefined;
  const fields = asObject(parseStoredJson(decoded));
  if (fields === undefined) return undefined;
  const subject =
    fields.subject === undefined
      ? undefined
      : validateInteractionSubject(fields.subject);
  if (fields.subject !== undefined && subject === undefined) return undefined;
  if (settledStatus === undefined) {
    return parsePendingEvidence(fields, subject, workspaceId, interactionId);
  }
  return parseSettledEvidence(
    fields,
    subject,
    workspaceId,
    interactionId,
    settledStatus,
  );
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

export function buildHydratedSettled(
  base: {
    readonly workspaceId: string;
    readonly interactionId: string;
    readonly payloadDigest: string;
    readonly admittedAtMs: number;
    readonly ackState: InteractionAckState;
    readonly subject?: InteractionSubject;
  },
  status: "done" | "refused",
  evidence: StoredJournalEvidence | undefined,
  purged: boolean,
):
  | {
      readonly ok: true;
      readonly value: {
        readonly workspaceId: string;
        readonly interactionId: string;
        readonly payloadDigest: string;
        readonly admittedAtMs: number;
        readonly ackState: InteractionAckState;
        readonly status: "done" | "refused";
        readonly subject?: InteractionSubject;
        readonly receipt?: ChatActionReceipt;
        readonly refusalCode?: BridgeFailureCode;
        readonly refusalReason?: string;
      };
    }
  | { readonly ok: false; readonly code: "corrupt-journal" } {
  if (status === "done") {
    if (evidence?.receipt === undefined && !purged) {
      return { ok: false, code: "corrupt-journal" };
    }
    return {
      ok: true,
      value: {
        ...base,
        status: "done",
        ...(evidence?.receipt === undefined
          ? {}
          : { receipt: evidence.receipt }),
      },
    };
  }
  if (
    (evidence?.refusalCode === undefined ||
      evidence?.refusalReason === undefined) &&
    !purged
  ) {
    return { ok: false, code: "corrupt-journal" };
  }
  return {
    ok: true,
    value: {
      ...base,
      status: "refused",
      ...(evidence?.refusalCode === undefined
        ? {}
        : { refusalCode: evidence.refusalCode }),
      ...(evidence?.refusalReason === undefined
        ? {}
        : { refusalReason: evidence.refusalReason }),
    },
  };
}

function mergeAdmitSubject(
  validatedSubject: InteractionSubject | undefined,
  validatedInput: PersistedInteractionInput | undefined,
): InteractionSubject | undefined {
  const chatUserId =
    validatedSubject?.chatUserId ?? validatedInput?.actor.chatUserId;
  const principalId = validatedSubject?.principalId;
  if (chatUserId === undefined && principalId === undefined) return undefined;
  return {
    ...(chatUserId === undefined ? {} : { chatUserId }),
    ...(principalId === undefined ? {} : { principalId }),
  };
}

function validAdmitHeader(input: {
  readonly workspaceId: string;
  readonly interactionId: string;
  readonly payloadDigest: string;
  readonly nowMs: number;
}): boolean {
  return (
    isSafeMs(input.nowMs) &&
    input.workspaceId.length > 0 &&
    input.interactionId.length > 0 &&
    input.payloadDigest.length > 0
  );
}

export function validateAdmitFields(input: {
  readonly workspaceId: string;
  readonly interactionId: string;
  readonly payloadDigest: string;
  readonly nowMs: number;
  readonly input?: PersistedInteractionInput;
  readonly subject?: InteractionSubject;
}):
  | {
      readonly ok: true;
      readonly validatedInput?: PersistedInteractionInput;
      readonly subject?: InteractionSubject;
    }
  | { readonly ok: false; readonly code: "invalid-input" } {
  if (!validAdmitHeader(input)) return { ok: false, code: "invalid-input" };
  const validatedInput =
    input.input === undefined
      ? undefined
      : validatePersistedInteractionInput(
          input.input,
          input.workspaceId,
          input.interactionId,
        );
  if (input.input !== undefined && validatedInput === undefined) {
    return { ok: false, code: "invalid-input" };
  }
  const validatedSubject =
    input.subject === undefined
      ? undefined
      : validateInteractionSubject(input.subject);
  if (input.subject !== undefined && validatedSubject === undefined) {
    return { ok: false, code: "invalid-input" };
  }
  const subject = mergeAdmitSubject(validatedSubject, validatedInput);
  return {
    ok: true,
    ...(validatedInput === undefined ? {} : { validatedInput }),
    ...(subject === undefined ? {} : { subject }),
  };
}
