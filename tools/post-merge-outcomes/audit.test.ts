import { describe, expect, it } from "bun:test";
import { analyze, type Pair } from "./analysis.ts";
import { buildAudit, GRADES_SCHEMA, parseGrades } from "./audit.ts";
import { DEFAULT_PROTOCOL } from "./protocol.ts";
import { SCENARIOS } from "./scenarios.ts";

function auditHistory() {
  const scenario = SCENARIOS.audit;
  expect(scenario).toBeDefined();
  return (scenario as NonNullable<typeof scenario>).build().history();
}

function audit(protocol = DEFAULT_PROTOCOL) {
  const analysis = analyze(auditHistory(), protocol);
  const pairs = analysis.readings[0]?.pairs ?? [];
  return buildAudit(pairs, protocol);
}

describe("the audit sheet", () => {
  it("samples each hidden group and hides both group and scoring features", () => {
    const built = audit();
    expect(built.sheet.sheetId).toMatch(/^[0-9a-f]{16}$/);
    expect(built.sheet.samples.flagged).toEqual({ available: 1, selected: 1 });
    expect(built.sheet.samples["loosely-flagged"]).toEqual({
      available: 1,
      selected: 1,
    });
    expect(built.sheet.samples.unflagged.selected).toBe(4);
    expect(built.sheet.rows).toHaveLength(6);
    for (const row of built.sheet.rows) {
      expect(Object.keys(row).sort()).toEqual([
        "baseCommit",
        "baseId",
        "laterCommit",
        "laterId",
        "pairId",
        "row",
      ]);
      const text = JSON.stringify(row);
      expect(text).not.toContain("flagged");
      expect(text).not.toContain("unflagged");
      expect(text).not.toContain("loosely");
      expect(text).not.toContain("linesTouched");
      expect(text).not.toContain("shareOfLaterChange");
      expect(text).not.toContain("daysAfterMerge");
      expect(text).not.toContain("laterCommitType");
    }
    expect(built.sheet.rows.map((r) => r.row)).toEqual([
      "row-01",
      "row-02",
      "row-03",
      "row-04",
      "row-05",
      "row-06",
    ]);
  });

  it("is deterministic for one seed and changes sheetId with another", () => {
    const first = audit();
    const second = audit();
    expect(first.sheet).toEqual(second.sheet);
    const other = audit({
      ...DEFAULT_PROTOCOL,
      audit: { ...DEFAULT_PROTOCOL.audit, seed: 2 },
    });
    expect(other.sheet.sheetId).not.toBe(first.sheet.sheetId);
    expect(other.sheet.rows.map((r) => r.pairId)).not.toEqual(
      first.sheet.rows.map((r) => r.pairId),
    );
  });

  it("states precision only from graded flagged rows bound to sheetId and pairId", () => {
    const built = audit();
    const flagged = built.sheet.rows.find(
      (r) => r.baseId === "pr#1" && r.laterId === "pr#2",
    );
    expect(flagged).toBeDefined();
    const other = built.sheet.rows.find((r) => r.pairId !== flagged?.pairId);
    expect(other).toBeDefined();
    const flaggedRow = flagged as NonNullable<typeof flagged>;
    const otherRow = other as NonNullable<typeof other>;
    const pairs =
      analyze(auditHistory(), DEFAULT_PROTOCOL).readings[0]?.pairs ?? [];
    const parsed = parseGrades({
      schema: GRADES_SCHEMA,
      sheetId: built.sheet.sheetId,
      grades: {
        [flaggedRow.pairId]: true,
        [otherRow.pairId]: true,
      },
    });
    expect(parsed.errors).toEqual([]);
    const graded = buildAudit(pairs, DEFAULT_PROTOCOL, parsed.grades);
    expect(graded.precision).toEqual({
      flaggedSelected: 1,
      flaggedGraded: 1,
      flaggedRealDefects: 1,
      share: 1,
    });
    const wrongParsed = parseGrades({
      schema: GRADES_SCHEMA,
      sheetId: built.sheet.sheetId,
      grades: { [flaggedRow.pairId]: false },
    });
    const wrong = buildAudit(pairs, DEFAULT_PROTOCOL, wrongParsed.grades);
    expect(wrong.precision.flaggedRealDefects).toBe(0);
    expect(wrong.precision.share).toBe(0);
  });

  it("rejects mismatched sheetId and unknown or bare ordinal grade keys", () => {
    const built = audit();
    const pairs =
      analyze(auditHistory(), DEFAULT_PROTOCOL).readings[0]?.pairs ?? [];
    const first = built.sheet.rows[0] as NonNullable<
      (typeof built.sheet.rows)[0]
    >;
    const wrongSheet = parseGrades({
      schema: GRADES_SCHEMA,
      sheetId: "0000000000000000",
      grades: { [first.pairId]: true },
    });
    expect(() =>
      buildAudit(pairs, DEFAULT_PROTOCOL, wrongSheet.grades),
    ).toThrow(/does not match audit sheet/);

    const ordinal = parseGrades({
      schema: GRADES_SCHEMA,
      sheetId: built.sheet.sheetId,
      grades: { "row-01": true },
    });
    expect(() => buildAudit(pairs, DEFAULT_PROTOCOL, ordinal.grades)).toThrow(
      /unknown or mismatched pair ids/,
    );
  });

  it("deduplicates pairs by commit identity rather than display id", () => {
    const pairA: Pair = {
      baseId: "pr#1",
      baseCommit: "1".repeat(40),
      laterId: "pr#2",
      laterCommit: "2".repeat(40),
      matched: 5,
      laterTotal: 6,
      share: 5 / 6,
      days: 1,
      commitType: "fix",
      classification: "type",
      baseBand: "small",
      group: "flagged",
    };
    const pairB: Pair = {
      ...pairA,
      baseCommit: "3".repeat(40),
      laterCommit: "4".repeat(40),
    };
    const built = buildAudit([pairA, pairB], DEFAULT_PROTOCOL);
    expect(built.sheet.samples.flagged.available).toBe(2);
    expect(built.sheet.rows).toHaveLength(2);
  });

  it("refuses malformed grades files and non-boolean grade values", () => {
    const badValue = parseGrades({
      schema: GRADES_SCHEMA,
      sheetId: "abcdef0123456789",
      grades: { "aaa:bbb": "yes" },
    });
    expect(badValue.grades).toBeUndefined();
    expect(badValue.errors).toContain("grades.aaa:bbb: must be true or false");
    expect(parseGrades([]).errors).toEqual([
      `grades: must be a ${GRADES_SCHEMA} object with schema, sheetId and grades`,
    ]);
  });
});
