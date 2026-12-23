import { describe, expect, it } from "bun:test";
import { analyze } from "./analysis.ts";
import { buildAudit, parseGrades } from "./audit.ts";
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
  it("samples each hidden group and hides the group of each row", () => {
    const built = audit();
    expect(built.sheet.samples.flagged).toEqual({ available: 1, selected: 1 });
    expect(built.sheet.samples["loosely-flagged"]).toEqual({
      available: 1,
      selected: 1,
    });
    expect(built.sheet.samples.unflagged.selected).toBe(4);
    expect(built.sheet.rows).toHaveLength(6);
    for (const row of built.sheet.rows) {
      expect("group" in row).toBe(false);
      const text = JSON.stringify(row);
      expect(text).not.toContain("flagged");
      expect(text).not.toContain("unflagged");
      expect(text).not.toContain("loosely");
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

  it("is deterministic for one seed and changes with another", () => {
    const first = audit();
    const second = audit();
    expect(first.sheet).toEqual(second.sheet);
    const other = audit({
      ...DEFAULT_PROTOCOL,
      audit: { ...DEFAULT_PROTOCOL.audit, seed: 2 },
    });
    expect(other.sheet.rows.map((r) => `${r.baseId}/${r.laterId}`)).not.toEqual(
      first.sheet.rows.map((r) => `${r.baseId}/${r.laterId}`),
    );
  });

  it("states precision only from graded flagged rows", () => {
    const built = audit();
    const flagged = built.sheet.rows.find(
      (r) => r.baseId === "pr#1" && r.laterId === "pr#2",
    );
    expect(flagged).toBeDefined();
    const other = built.sheet.rows.find((r) => r.row !== flagged?.row);
    expect(other).toBeDefined();
    const flaggedRow = flagged as NonNullable<typeof flagged>;
    const otherRow = other as NonNullable<typeof other>;
    const grades = {
      [flaggedRow.row]: true,
      [otherRow.row]: true,
    };
    const pairs =
      analyze(auditHistory(), DEFAULT_PROTOCOL).readings[0]?.pairs ?? [];
    const graded = buildAudit(pairs, DEFAULT_PROTOCOL, grades);
    expect(graded.precision).toEqual({
      flaggedSelected: 1,
      flaggedGraded: 1,
      flaggedRealDefects: 1,
      share: 1,
    });
    const wrong = buildAudit(pairs, DEFAULT_PROTOCOL, {
      [flaggedRow.row]: false,
    });
    expect(wrong.precision.flaggedRealDefects).toBe(0);
    expect(wrong.precision.share).toBe(0);
  });

  it("refuses grades that are not booleans", () => {
    const parsed = parseGrades({ "row-01": "yes" });
    expect(parsed.grades).toBeUndefined();
    expect(parsed.errors).toContain("grades.row-01: must be true or false");
    expect(parseGrades([]).errors).toEqual([
      "grades: must be an object keyed by row id",
    ]);
  });
});
