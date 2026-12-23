/**
 * The seeded audit sheet: a deterministic sample from three groups (flagged,
 * loosely flagged and unflagged controls). Each row hides the group it came
 * from, so a person grades the outcome of each later change without knowing
 * whether the thresholds flagged it. Once rows are graded, the report states
 * the flagged group's precision.
 */
import { createHash } from "node:crypto";
import { isRecord } from "../../lib/record.ts";
import type { Pair } from "./analysis.ts";
import type { Protocol } from "./protocol.ts";

export type AuditGroup = "flagged" | "loosely-flagged" | "unflagged";

export interface AuditRow {
  row: string;
  baseId: string;
  laterId: string;
  linesTouched: number;
  shareOfLaterChange: number;
  daysAfterMerge: number;
  laterCommitType: string | null;
}

export interface AuditSampleCounts {
  available: number;
  selected: number;
}

export interface AuditSheet {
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

export type Grades = Record<string, boolean>;

function hashKey(...parts: (string | number)[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

function pairKey(pair: Pair): string {
  return `${pair.baseId}\0${pair.laterId}`;
}

function select(
  pairs: readonly Pair[],
  limit: number,
  seed: number,
  group: AuditGroup,
): Pair[] {
  const unique = new Map<string, Pair>();
  for (const pair of pairs)
    if (!unique.has(pairKey(pair))) unique.set(pairKey(pair), pair);
  return [...unique.values()]
    .sort((a, b) => {
      const ak = hashKey(seed, group, a.baseId, a.laterId);
      const bk = hashKey(seed, group, b.baseId, b.laterId);
      if (ak !== bk) return ak.localeCompare(bk);
      return pairKey(a).localeCompare(pairKey(b));
    })
    .slice(0, limit);
}

export function buildAudit(
  pairs: readonly Pair[],
  protocol: Protocol,
  grades?: Grades,
): Audit {
  const groups: Record<AuditGroup, Pair[]> = {
    flagged: pairs.filter((p) => p.group === "flagged"),
    "loosely-flagged": pairs.filter((p) => p.group === "loosely-flagged"),
    unflagged: pairs.filter((p) => p.group === "unflagged"),
  };
  const selected: { group: AuditGroup; pair: Pair }[] = [];
  const samples = {} as Record<AuditGroup, AuditSampleCounts>;
  for (const group of ["flagged", "loosely-flagged", "unflagged"] as const) {
    const chosen = select(
      groups[group],
      protocol.audit[
        group === "flagged"
          ? "flagged"
          : group === "loosely-flagged"
            ? "looselyFlagged"
            : "unflagged"
      ],
      protocol.audit.seed,
      group,
    );
    const unique = new Set(groups[group].map(pairKey)).size;
    samples[group] = { available: unique, selected: chosen.length };
    for (const pair of chosen) selected.push({ group, pair });
  }
  const ordered = [...selected].sort((a, b) => {
    const ak = hashKey(
      protocol.audit.seed,
      "row",
      a.group,
      a.pair.baseId,
      a.pair.laterId,
    );
    const bk = hashKey(
      protocol.audit.seed,
      "row",
      b.group,
      b.pair.baseId,
      b.pair.laterId,
    );
    return ak.localeCompare(bk);
  });
  const rows: AuditRow[] = [];
  const rowGroup = new Map<string, AuditGroup>();
  ordered.forEach((entry, index) => {
    const id = `row-${String(index + 1).padStart(2, "0")}`;
    rowGroup.set(id, entry.group);
    rows.push({
      row: id,
      baseId: entry.pair.baseId,
      laterId: entry.pair.laterId,
      linesTouched: entry.pair.matched,
      shareOfLaterChange: entry.pair.share,
      daysAfterMerge: entry.pair.days,
      laterCommitType: entry.pair.commitType ?? null,
    });
  });
  const flaggedRows = rows.filter((row) => rowGroup.get(row.row) === "flagged");
  const graded = flaggedRows.filter((row) => grades?.[row.row] !== undefined);
  const real = graded.filter((row) => grades?.[row.row] === true).length;
  return {
    sheet: { seed: protocol.audit.seed, samples, rows },
    precision: {
      flaggedSelected: flaggedRows.length,
      flaggedGraded: graded.length,
      flaggedRealDefects: real,
      share: graded.length === 0 ? null : real / graded.length,
    },
  };
}

export function parseGrades(raw: unknown): {
  grades?: Grades;
  errors: string[];
} {
  if (!isRecord(raw))
    return { errors: ["grades: must be an object keyed by row id"] };
  const grades: Grades = {};
  const errors: string[] = [];
  for (const [row, value] of Object.entries(raw)) {
    if (typeof value !== "boolean")
      errors.push(`grades.${row}: must be true or false`);
    else grades[row] = value;
  }
  return errors.length > 0 ? { errors } : { grades, errors };
}
