// Scope: validation, manifest parsing, and defensive copying for recovery-log
// entries that carry up to five independently erasable texts (`sqlite-redo-v2`).
import { createHash } from "node:crypto";
import {
  type AppendRecoveryEntry,
  MAX_ENTRY_EVIDENCE,
  MAX_ENTRY_EVIDENCE_BYTES,
  MAX_EVIDENCE_OBJECT_ID_BYTES,
  type RecoveryEvidence,
  type RecoveryEvidenceRef,
  type RecoveryFailureCode,
} from "./port.ts";

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function isDigest(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length === 71 &&
    DIGEST_PATTERN.test(value)
  );
}

function isNonEmptyText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.isWellFormed() &&
    !value.includes("\0")
  );
}

function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function validateEvidenceItem(value: unknown): RecoveryFailureCode | undefined {
  if (typeof value !== "object" || value === null) return "invalid-input";
  const item = value as Partial<RecoveryEvidence>;
  if (
    !isNonEmptyText(item.objectId) ||
    !isRevision(item.revision) ||
    !isDigest(item.digest) ||
    !(item.bytes instanceof Uint8Array)
  ) {
    return "invalid-input";
  }
  return sha256(item.bytes) === item.digest
    ? undefined
    : "payload-digest-mismatch";
}

function isEvidenceRef(value: unknown): value is RecoveryEvidenceRef {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  if (Object.keys(value).length !== 3) return false;
  const ref = value as Partial<RecoveryEvidenceRef>;
  return (
    isNonEmptyText(ref.objectId) &&
    isRevision(ref.revision) &&
    isDigest(ref.digest)
  );
}

function parseTransitionObject(
  decidedTransition: string,
):
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false } {
  if (!decidedTransition.startsWith("{")) return { ok: false };
  try {
    const parsed: unknown = JSON.parse(decidedTransition);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return { ok: false };
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

function extractManifestRefs(
  raw: unknown,
): readonly RecoveryEvidenceRef[] | undefined {
  if (
    !Array.isArray(raw) ||
    raw.length < 1 ||
    raw.length > MAX_ENTRY_EVIDENCE
  ) {
    return undefined;
  }
  const refs: RecoveryEvidenceRef[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    if (!(i in raw)) return undefined;
    const entry = raw[i];
    if (!isEvidenceRef(entry) || seen.has(entry.objectId)) return undefined;
    seen.add(entry.objectId);
    refs.push({
      objectId: entry.objectId,
      revision: entry.revision,
      digest: entry.digest,
    });
  }
  return refs;
}

export type EvidenceManifest =
  | { readonly kind: "none" }
  | { readonly kind: "manifest"; readonly refs: readonly RecoveryEvidenceRef[] }
  | { readonly kind: "invalid" };

/** Parses the evidence manifest from `decidedTransition` when the entry uses
 * the `sqlite-redo-v2` form (or names an `evidence` list). Plain v1 and test
 * transitions without an `evidence` field return `{ kind: "none" }`. */
export function parseEvidenceManifest(
  decidedTransition: string,
): EvidenceManifest {
  const parsed = parseTransitionObject(decidedTransition);
  if (!parsed.ok) return { kind: "none" };
  const record = parsed.value;
  const isV2 = record.kind === "sqlite-redo-v2";
  const hasEvidence = Object.hasOwn(record, "evidence");
  if (!isV2 && !hasEvidence) return { kind: "none" };
  if (record.kind === "sqlite-redo-v1" && hasEvidence)
    return { kind: "invalid" };
  const refs = extractManifestRefs(record.evidence);
  return refs ? { kind: "manifest", refs } : { kind: "invalid" };
}

/** Validates an explicit multi-evidence list (1..5 items, unique `objectId` of
 * bounded length, bounded total size, valid keys, bytes, and SHA-256 digests).
 * Both bounds apply to a list only: a single `evidence` keeps its own rules. */
export function validateEvidenceListItems(
  items: unknown,
): RecoveryFailureCode | undefined {
  if (
    !Array.isArray(items) ||
    items.length < 1 ||
    items.length > MAX_ENTRY_EVIDENCE
  ) {
    return "invalid-input";
  }
  const seen = new Set<string>();
  let totalBytes = 0;
  for (let i = 0; i < items.length; i += 1) {
    if (!(i in items)) return "invalid-input";
    const fault = validateEvidenceItem(items[i]);
    if (fault) return fault;
    const { objectId, bytes } = items[i] as RecoveryEvidence;
    if (seen.has(objectId)) return "invalid-input";
    if (Buffer.byteLength(objectId) > MAX_EVIDENCE_OBJECT_ID_BYTES)
      return "invalid-input";
    seen.add(objectId);
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_ENTRY_EVIDENCE_BYTES) return "tail-limit-exceeded";
  }
  return undefined;
}

function sameRef(
  item: RecoveryEvidence | undefined,
  ref: RecoveryEvidenceRef | undefined,
): boolean {
  return (
    item !== undefined &&
    ref !== undefined &&
    item.objectId === ref.objectId &&
    item.revision === ref.revision &&
    item.digest === ref.digest
  );
}

function matchManifest(
  refs: readonly RecoveryEvidenceRef[],
  items: readonly RecoveryEvidence[],
): RecoveryFailureCode | undefined {
  const byKey = new Map<string, RecoveryEvidence>();
  for (const item of items) {
    byKey.set(`${item.objectId}\0${item.revision}`, item);
  }
  for (const ref of refs) {
    const found = byKey.get(`${ref.objectId}\0${ref.revision}`);
    if (!found) return "payload-missing";
    if (found.digest !== ref.digest) return "payload-digest-mismatch";
  }
  if (items.length !== refs.length) return "invalid-input";
  for (let i = 0; i < refs.length; i += 1) {
    if (!sameRef(items[i], refs[i])) return "invalid-input";
  }
  return undefined;
}

/** Validates single or multi-evidence fields on `AppendRecoveryEntry`, ensuring
 * every `sqlite-redo-v2` manifest matches its attached blobs 1:1 before any
 * database write begins. */
export function validateAppendEvidence(
  request: AppendRecoveryEntry,
): RecoveryFailureCode | undefined {
  if (request.evidence !== undefined && request.evidenceList !== undefined)
    return "invalid-input";
  const manifest = parseEvidenceManifest(request.decidedTransition);
  if (manifest.kind === "invalid") return "invalid-input";

  if (request.evidenceList === undefined) {
    if (manifest.kind === "manifest") {
      return request.evidence === undefined
        ? "payload-missing"
        : "invalid-input";
    }
    return request.evidence === undefined
      ? undefined
      : validateEvidenceItem(request.evidence);
  }

  const listFault = validateEvidenceListItems(request.evidenceList);
  if (listFault) return listFault;
  if (manifest.kind !== "manifest") return "invalid-input";
  return matchManifest(manifest.refs, request.evidenceList);
}

/** Evidence rows carried by `request` (0, 1, or 1..5). */
export function appendEvidenceItems(
  request: AppendRecoveryEntry,
): readonly RecoveryEvidence[] {
  if (request.evidenceList !== undefined) return request.evidenceList;
  return request.evidence === undefined ? [] : [request.evidence];
}

/** Total byte length of all evidence rows carried by `request`. */
export function totalEvidenceBytes(request: AppendRecoveryEntry): number {
  let total = 0;
  for (const item of appendEvidenceItems(request))
    total += item.bytes.byteLength;
  return total;
}

function cloneEvidenceItem(
  item: RecoveryEvidence | undefined,
): RecoveryEvidence | undefined {
  if (!item || typeof item !== "object") return item;
  return {
    ...item,
    bytes:
      item.bytes instanceof Uint8Array
        ? new Uint8Array(item.bytes)
        : item.bytes,
  };
}

function cloneEvidenceList(
  list: readonly RecoveryEvidence[] | undefined,
): readonly RecoveryEvidence[] | undefined {
  if (!Array.isArray(list)) return list;
  const copy = new Array<RecoveryEvidence>(list.length);
  for (let i = 0; i < list.length; i += 1) {
    if (!(i in list)) continue;
    copy[i] = cloneEvidenceItem(list[i]) as RecoveryEvidence;
  }
  return copy;
}

/** Copies mutable byte arrays synchronously so caller mutation after `append()`
 * cannot alter stored payloads or evidence, while preserving invalid shapes for
 * `validateAppend` to refuse. */
export function cloneAppendEvidence(
  input: AppendRecoveryEntry,
): AppendRecoveryEntry {
  const payload =
    input.payload instanceof Uint8Array
      ? new Uint8Array(input.payload)
      : input.payload;
  const evidence = cloneEvidenceItem(input.evidence);
  const evidenceList = cloneEvidenceList(input.evidenceList);
  return {
    ...input,
    payload,
    ...(evidence !== undefined ? { evidence } : {}),
    ...(evidenceList !== undefined ? { evidenceList } : {}),
  };
}

/** Extracts the immutable hash-chained references for a validated list. */
export function evidenceRefsOf(
  items: readonly RecoveryEvidence[],
): readonly RecoveryEvidenceRef[] {
  return items.map(({ objectId, revision, digest }) => ({
    objectId,
    revision,
    digest,
  }));
}
