/**
 * The optional evidence file (`post-merge-outcomes-evidence/v1`): attributes
 * and statements the local git history does not carry, keyed by change id. A
 * field left out is unknown; no field may be `null` to mean unknown.
 */
import { isRecord } from "../../lib/record.ts";
import type { Attributes, Change, History } from "./model.ts";
import { normalizeTarget } from "./model.ts";

export const SCHEMA = "post-merge-outcomes-evidence/v1";

export interface ChangeEvidence extends Attributes {
  commitType?: string;
  labels?: string[];
  reverts?: string;
  repairs?: string;
  plannedFollowUp?: string;
  mechanical?: boolean;
}

export interface EvidenceFile {
  schema: string;
  changes: Map<string, ChangeEvidence>;
}

export interface EvidenceApplication {
  unmatched: string[];
  ambiguous: { id: string; count: number }[];
}

const TEXT_FIELDS = [
  "kindOfWork",
  "checksState",
  "model",
  "account",
  "mergedBy",
  "commitType",
  "reverts",
  "repairs",
  "plannedFollowUp",
] as const;

const ALLOWED_FIELDS = new Set<string>([
  ...TEXT_FIELDS,
  "reviewRounds",
  "reviewConverged",
  "labels",
  "mechanical",
]);

const ATTRIBUTE_COPY_KEYS = [
  "kindOfWork",
  "reviewRounds",
  "reviewConverged",
  "checksState",
  "model",
  "account",
  "mergedBy",
] as const;

function parseTextFields(
  raw: Record<string, unknown>,
  where: string,
  out: ChangeEvidence,
  errors: string[],
): void {
  for (const key of TEXT_FIELDS) {
    if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue;
    const value = raw[key];
    if (typeof value !== "string" || value.trim() === "") {
      errors.push(`${where}.${key}: must be a non-empty string`);
      continue;
    }
    const trimmed = value.trim();
    out[key] = key === "commitType" ? trimmed.toLowerCase() : trimmed;
  }
}

function parseTypedFields(
  raw: Record<string, unknown>,
  where: string,
  out: ChangeEvidence,
  errors: string[],
): void {
  if (Object.hasOwn(raw, "reviewRounds") && raw.reviewRounds !== undefined) {
    const rounds = raw.reviewRounds;
    if (typeof rounds !== "number" || !Number.isInteger(rounds) || rounds < 0)
      errors.push(`${where}.reviewRounds: must be a whole number, 0 or more`);
    else out.reviewRounds = rounds;
  }
  for (const flag of ["reviewConverged", "mechanical"] as const) {
    if (!Object.hasOwn(raw, flag) || raw[flag] === undefined) continue;
    if (typeof raw[flag] !== "boolean")
      errors.push(`${where}.${flag}: must be true or false`);
    else out[flag] = raw[flag];
  }
  if (Object.hasOwn(raw, "labels") && raw.labels !== undefined)
    parseLabels(raw.labels, where, out, errors);
}

function parseLabels(
  value: unknown,
  where: string,
  out: ChangeEvidence,
  errors: string[],
): void {
  if (
    !Array.isArray(value) ||
    value.some((x) => typeof x !== "string" || x.trim() === "")
  ) {
    errors.push(`${where}.labels: must be a list of non-empty strings`);
    return;
  }
  out.labels = (value as string[]).map((x) => x.trim());
}

function checkExclusiveStatements(
  out: ChangeEvidence,
  where: string,
  errors: string[],
): void {
  const declared = (["reverts", "repairs", "plannedFollowUp"] as const).filter(
    (field) => out[field] !== undefined,
  );
  if (declared.length > 1)
    errors.push(
      `${where}: conflicting statements (${declared.join(", ")}); declare at most one of reverts, repairs, plannedFollowUp`,
    );
}

function parseEntry(
  raw: unknown,
  where: string,
  errors: string[],
): ChangeEvidence | undefined {
  if (!isRecord(raw)) {
    errors.push(`${where}: must be an object`);
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_FIELDS.has(key))
      errors.push(`${where}.${key}: not an evidence field`);
  }
  const before = errors.length;
  const out: ChangeEvidence = {};
  parseTextFields(raw, where, out, errors);
  parseTypedFields(raw, where, out, errors);
  checkExclusiveStatements(out, where, errors);
  return errors.length === before ? out : undefined;
}

function isValidChangeKey(id: string): boolean {
  // Reject blank/whitespace-only keys and ASCII control characters.
  if (id.trim() === "") return false;
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function parseEvidenceFile(raw: unknown): {
  evidence?: EvidenceFile;
  errors: string[];
} {
  const errors: string[] = [];
  if (!isRecord(raw)) return { errors: ["evidence: must be an object"] };
  if (raw.schema !== SCHEMA) errors.push(`schema: must be ${SCHEMA}`);
  for (const key of Object.keys(raw)) {
    if (key !== "schema" && key !== "changes")
      errors.push(`${key}: not an evidence file field`);
  }
  if (!isRecord(raw.changes)) {
    errors.push("changes: must be an object keyed by change id");
    return { errors };
  }
  const changes = new Map<string, ChangeEvidence>();
  for (const key of Object.keys(raw.changes)) {
    if (!isValidChangeKey(key)) {
      errors.push(`changes.${JSON.stringify(key)}: invalid change id`);
      continue;
    }
    const parsed = parseEntry(raw.changes[key], `changes.${key}`, errors);
    if (parsed !== undefined) changes.set(key.trim(), parsed);
  }
  return errors.length > 0
    ? { errors }
    : { evidence: { schema: SCHEMA, changes }, errors };
}

function applyEntryToChange(change: Change, evidence: ChangeEvidence): void {
  const attrs: Attributes = { ...change.attributes };
  let attrsChanged = false;
  for (const key of ATTRIBUTE_COPY_KEYS) {
    const value = evidence[key];
    if (value !== undefined) {
      (attrs as Record<string, unknown>)[key] = value;
      attrsChanged = true;
    }
  }
  if (attrsChanged) change.attributes = attrs;
  if (evidence.commitType !== undefined)
    change.commitType = evidence.commitType;
  if (evidence.labels !== undefined) change.labels = evidence.labels;
  if (evidence.reverts !== undefined)
    change.reverts = normalizeTarget(evidence.reverts);
  if (evidence.repairs !== undefined)
    change.repairs = normalizeTarget(evidence.repairs);
  if (evidence.plannedFollowUp !== undefined)
    change.plannedFollowUp = normalizeTarget(evidence.plannedFollowUp);
  if (evidence.mechanical !== undefined)
    change.mechanical = evidence.mechanical;
}

function indexHistoryChanges(changes: readonly Change[]): {
  byId: Map<string, Change[]>;
  byCommit: Map<string, Change[]>;
} {
  const byId = new Map<string, Change[]>();
  const byCommit = new Map<string, Change[]>();
  for (const change of changes) {
    const idList = byId.get(change.id) ?? [];
    idList.push(change);
    byId.set(change.id, idList);
    const sha = change.mergeCommit.toLowerCase();
    const shaList = byCommit.get(sha) ?? [];
    shaList.push(change);
    byCommit.set(sha, shaList);
  }
  return { byId, byCommit };
}

/** Merge the evidence file into the history; unmatched and ambiguous ids are named back. */
export function applyEvidence(
  history: History,
  file: EvidenceFile,
): EvidenceApplication {
  const { byId, byCommit } = indexHistoryChanges(
    history.changes.filter((change) => !change.replayOnly),
  );
  const unmatched: string[] = [];
  const ambiguous: { id: string; count: number }[] = [];
  for (const [id, evidence] of file.changes) {
    const matches = byId.get(id) ?? byCommit.get(id.toLowerCase()) ?? [];
    if (matches.length === 0) {
      unmatched.push(id);
      continue;
    }
    if (matches.length > 1) {
      ambiguous.push({ id, count: matches.length });
      continue;
    }
    applyEntryToChange(matches[0] as Change, evidence);
  }
  return { unmatched, ambiguous };
}
