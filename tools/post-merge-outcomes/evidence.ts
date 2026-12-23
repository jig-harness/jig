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
  changes: Record<string, ChangeEvidence>;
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

function parseEntry(
  raw: unknown,
  where: string,
  errors: string[],
): ChangeEvidence | undefined {
  if (!isRecord(raw)) {
    errors.push(`${where}: must be an object`);
    return undefined;
  }
  const allowed = new Set([
    ...TEXT_FIELDS,
    "reviewRounds",
    "reviewConverged",
    "labels",
    "mechanical",
  ]);
  for (const key of Object.keys(raw))
    if (!allowed.has(key))
      errors.push(`${where}.${key}: not an evidence field`);
  const out: ChangeEvidence = {};
  const before = errors.length;
  for (const key of TEXT_FIELDS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value === "")
      errors.push(`${where}.${key}: must be a non-empty string`);
    else out[key] = value;
  }
  if (raw.reviewRounds !== undefined) {
    const value = raw.reviewRounds;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
      errors.push(`${where}.reviewRounds: must be a whole number, 0 or more`);
    else out.reviewRounds = value;
  }
  if (raw.reviewConverged !== undefined) {
    if (typeof raw.reviewConverged !== "boolean")
      errors.push(`${where}.reviewConverged: must be true or false`);
    else out.reviewConverged = raw.reviewConverged;
  }
  if (raw.mechanical !== undefined) {
    if (typeof raw.mechanical !== "boolean")
      errors.push(`${where}.mechanical: must be true or false`);
    else out.mechanical = raw.mechanical;
  }
  if (raw.labels !== undefined) {
    if (
      !Array.isArray(raw.labels) ||
      raw.labels.some((x) => typeof x !== "string" || x === "")
    )
      errors.push(`${where}.labels: must be a list of non-empty strings`);
    else out.labels = raw.labels as string[];
  }
  return errors.length === before ? out : undefined;
}

export function parseEvidenceFile(raw: unknown): {
  evidence?: EvidenceFile;
  errors: string[];
} {
  const errors: string[] = [];
  if (!isRecord(raw)) return { errors: ["evidence: must be an object"] };
  if (raw.schema !== SCHEMA) errors.push(`schema: must be ${SCHEMA}`);
  if (!isRecord(raw.changes)) {
    errors.push("changes: must be an object keyed by change id");
    return { errors };
  }
  const changes: Record<string, ChangeEvidence> = {};
  for (const [id, entry] of Object.entries(raw.changes)) {
    const parsed = parseEntry(entry, `changes.${id}`, errors);
    if (parsed) changes[id] = parsed;
  }
  for (const key of Object.keys(raw))
    if (key !== "schema" && key !== "changes")
      errors.push(`${key}: not an evidence file field`);
  return errors.length > 0
    ? { errors }
    : { evidence: { schema: SCHEMA, changes }, errors };
}

/** Merge the evidence file into the history; unmatched ids are named back. */
export function applyEvidence(
  history: History,
  file: EvidenceFile,
): { unmatched: string[] } {
  const byId = new Map<string, Change[]>();
  for (const change of history.changes) {
    const list = byId.get(change.id) ?? [];
    list.push(change);
    byId.set(change.id, list);
  }
  const unmatched: string[] = [];
  for (const [id, evidence] of Object.entries(file.changes)) {
    const matches = byId.get(id) ?? [];
    if (matches.length === 0) {
      unmatched.push(id);
      continue;
    }
    for (const change of matches) {
      if (evidence.kindOfWork !== undefined)
        change.attributes = {
          ...change.attributes,
          kindOfWork: evidence.kindOfWork,
        };
      if (evidence.reviewRounds !== undefined)
        change.attributes = {
          ...change.attributes,
          reviewRounds: evidence.reviewRounds,
        };
      if (evidence.reviewConverged !== undefined)
        change.attributes = {
          ...change.attributes,
          reviewConverged: evidence.reviewConverged,
        };
      if (evidence.checksState !== undefined)
        change.attributes = {
          ...change.attributes,
          checksState: evidence.checksState,
        };
      if (evidence.model !== undefined)
        change.attributes = { ...change.attributes, model: evidence.model };
      if (evidence.account !== undefined)
        change.attributes = { ...change.attributes, account: evidence.account };
      if (evidence.mergedBy !== undefined)
        change.attributes = {
          ...change.attributes,
          mergedBy: evidence.mergedBy,
        };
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
  }
  return { unmatched };
}
