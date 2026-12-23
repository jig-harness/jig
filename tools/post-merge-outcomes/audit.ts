/**
 * The seeded audit sheet: a deterministic sample from three groups (flagged,
 * loosely flagged and unflagged controls). Published rows carry only the
 * change identities a person needs to inspect the commits, keeping threshold
 * inputs and group membership private. Grades bind to the sheet's digest and
 * stable commit-pair keys so an outdated or mismatched grade file fails closed.
 */
import { createHash } from "node:crypto";
import { isRecord } from "../../lib/record.ts";
import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";
import type { Pair } from "./analysis.ts";
import { digest, type Protocol } from "./protocol.ts";

export const GRADES_SCHEMA = "post-merge-outcomes-grades/v1";

export type AuditGroup = "flagged" | "loosely-flagged" | "unflagged";

/** Blind grading view: contains only identities to inspect, never scoring features. */
export interface AuditRow {
  row: string;
  pairId: string;
  baseId: string;
  baseCommit: string;
  laterId: string;
  laterCommit: string;
}

export interface AuditSampleCounts {
  available: number;
  selected: number;
}

export interface AuditSheet {
  sheetId: string;
  seed: number;
  samples: Record<AuditGroup, AuditSampleCounts>;
  rows: AuditRow[];
}

export interface Precision {
  flaggedSelected: number;
  flaggedGraded: number;
  flaggedRealDefects: number;
  share: number | null;
}

export interface Audit {
  sheet: AuditSheet;
  precision: Precision;
}

export interface GradesFile {
  schema: string;
  sheetId: string;
  grades: Map<string, boolean>;
}

const SHEET_ID_PATTERN = /^[0-9a-f]{16}$/;

function hashKey(...parts: (string | number)[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

export function pairIdOf(baseCommit: string, laterCommit: string): string {
  return `${baseCommit}:${laterCommit}`;
}

function pairKey(pair: Pair): string {
  return pairIdOf(pair.baseCommit, pair.laterCommit);
}

function limitFor(protocol: Protocol, group: AuditGroup): number {
  if (group === "flagged") return protocol.audit.flagged;
  if (group === "loosely-flagged") return protocol.audit.looselyFlagged;
  return protocol.audit.unflagged;
}

function selectGroup(
  pairs: readonly Pair[],
  limit: number,
  seed: number,
  group: AuditGroup,
): { chosen: Pair[]; available: number } {
  const unique = new Map<string, Pair>();
  for (const pair of pairs) {
    const key = pairKey(pair);
    if (!unique.has(key)) unique.set(key, pair);
  }
  const chosen = [...unique.values()]
    .sort((a, b) => {
      const ak = hashKey(seed, group, a.baseCommit, a.laterCommit);
      const bk = hashKey(seed, group, b.baseCommit, b.laterCommit);
      if (ak !== bk) return ak.localeCompare(bk);
      return pairKey(a).localeCompare(pairKey(b));
    })
    .slice(0, limit);
  return { chosen, available: unique.size };
}

function computeSheetId(protocol: Protocol, rows: readonly AuditRow[]): string {
  const payload = JSON.stringify({
    seed: protocol.audit.seed,
    protocolDigest: digest(protocol),
    rows: rows.map((r) => [r.row, r.pairId]),
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

function gradeFlaggedRows(
  sheetId: string,
  rows: readonly AuditRow[],
  rowGroup: ReadonlyMap<string, AuditGroup>,
  grades: GradesFile | undefined,
): Precision {
  const flaggedRows = rows.filter(
    (row) => rowGroup.get(row.pairId) === "flagged",
  );
  if (grades === undefined) {
    return {
      flaggedSelected: flaggedRows.length,
      flaggedGraded: 0,
      flaggedRealDefects: 0,
      share: null,
    };
  }
  if (grades.sheetId !== sheetId) {
    throw new ExitError(
      USAGE_EXIT,
      `grades sheetId ${grades.sheetId} does not match audit sheet ${sheetId}`,
    );
  }
  const validPairIds = new Set(rows.map((r) => r.pairId));
  const unknownKeys = [...grades.grades.keys()].filter(
    (key) => !validPairIds.has(key),
  );
  if (unknownKeys.length > 0) {
    throw new ExitError(
      USAGE_EXIT,
      `grades contain unknown or mismatched pair ids: ${unknownKeys.join(", ")}`,
    );
  }
  const graded = flaggedRows.filter((row) => grades.grades.has(row.pairId));
  const real = graded.filter(
    (row) => grades.grades.get(row.pairId) === true,
  ).length;
  return {
    flaggedSelected: flaggedRows.length,
    flaggedGraded: graded.length,
    flaggedRealDefects: real,
    share: graded.length === 0 ? null : real / graded.length,
  };
}

export function buildAudit(
  pairs: readonly Pair[],
  protocol: Protocol,
  grades?: GradesFile,
): Audit {
  const selected: { group: AuditGroup; pair: Pair }[] = [];
  const samples = {} as Record<AuditGroup, AuditSampleCounts>;
  for (const group of ["flagged", "loosely-flagged", "unflagged"] as const) {
    const groupPairs = pairs.filter((p) => p.group === group);
    const { chosen, available } = selectGroup(
      groupPairs,
      limitFor(protocol, group),
      protocol.audit.seed,
      group,
    );
    samples[group] = { available, selected: chosen.length };
    for (const pair of chosen) selected.push({ group, pair });
  }
  const ordered = [...selected].sort((a, b) => {
    const ak = hashKey(
      protocol.audit.seed,
      "row",
      a.group,
      a.pair.baseCommit,
      a.pair.laterCommit,
    );
    const bk = hashKey(
      protocol.audit.seed,
      "row",
      b.group,
      b.pair.baseCommit,
      b.pair.laterCommit,
    );
    return ak.localeCompare(bk);
  });
  const rows: AuditRow[] = [];
  const rowGroup = new Map<string, AuditGroup>();
  ordered.forEach((entry, index) => {
    const row = `row-${String(index + 1).padStart(2, "0")}`;
    const pairId = pairKey(entry.pair);
    rowGroup.set(pairId, entry.group);
    rows.push({
      row,
      pairId,
      baseId: entry.pair.baseId,
      baseCommit: entry.pair.baseCommit,
      laterId: entry.pair.laterId,
      laterCommit: entry.pair.laterCommit,
    });
  });
  const sheetId = computeSheetId(protocol, rows);
  const precision = gradeFlaggedRows(sheetId, rows, rowGroup, grades);
  return {
    sheet: { sheetId, seed: protocol.audit.seed, samples, rows },
    precision,
  };
}

export function parseGrades(raw: unknown): {
  grades?: GradesFile;
  errors: string[];
} {
  if (!isRecord(raw))
    return {
      errors: [
        `grades: must be a ${GRADES_SCHEMA} object with schema, sheetId and grades`,
      ],
    };
  const errors: string[] = [];
  for (const key of Object.keys(raw)) {
    if (key !== "schema" && key !== "sheetId" && key !== "grades")
      errors.push(`${key}: not a grades file field`);
  }
  if (raw.schema !== GRADES_SCHEMA)
    errors.push(`schema: must be ${GRADES_SCHEMA}`);
  if (typeof raw.sheetId !== "string" || !SHEET_ID_PATTERN.test(raw.sheetId))
    errors.push("sheetId: must be a 16-hex audit sheet id");
  if (!isRecord(raw.grades)) {
    errors.push("grades: must be an object keyed by pair id");
    return { errors };
  }
  const map = new Map<string, boolean>();
  for (const key of Object.keys(raw.grades)) {
    const value = raw.grades[key];
    if (key.trim() === "") errors.push("grades: pair id must be non-empty");
    else if (typeof value !== "boolean")
      errors.push(`grades.${key}: must be true or false`);
    else map.set(key, value);
  }
  return errors.length > 0
    ? { errors }
    : {
        grades: {
          schema: GRADES_SCHEMA,
          sheetId: raw.sheetId as string,
          grades: map,
        },
        errors,
      };
}
