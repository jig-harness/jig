import { describe, expect, test } from "bun:test";
import {
  compactSummaryReport,
  parseSummaryReportLite,
  rebuildSummaryUnaddressed,
} from "../../../packages/harness/src/shared/summary-compact.ts";
import type { SummaryReport } from "../../../packages/harness/src/skills/drive-pr/summary-findings.ts";

function sampleReport(): SummaryReport {
  const f1 = {
    fingerprint: "fp-aaa111",
    source: "backlog" as const,
    path: "src/a.ts",
    line: 12,
    severity: "high",
    category: "correctness",
    text: "Long unaddressed finding explanation ".repeat(15),
    addressed: false,
  };
  const f2 = {
    fingerprint: "fp-bbb222",
    source: "body" as const,
    path: "src/b.ts",
    line: 4,
    severity: "low",
    category: "style",
    text: "Addressed finding text",
    addressed: true,
    answerOutcome: "accepted",
  };
  return {
    pr: 123,
    stickyCommentId: 999,
    declaredUnanchored: 1,
    total: 2,
    findings: [f1, f2],
    unaddressed: [f1],
    ignoredBacklog: [
      {
        fingerprint: "fp-ign333",
        path: "src/c.ts",
        line: 99,
        dimension: "correctness",
        severity: "low",
        category: "nit",
        reason: "winddown-deferred",
        blocking: false,
        comment: "Very long ignored backlog comment prose ".repeat(25),
      },
    ],
    notBlockingBacklog: [],
  };
}

describe("summary-compact", () => {
  test("deduplicates unaddressed to fingerprints and omits ignoredBacklog comment prose", () => {
    const raw = sampleReport();
    const compact = compactSummaryReport(raw);

    expect(compact.findings).toEqual(raw.findings);
    expect(compact.unaddressed).toEqual(["fp-aaa111"]);
    expect(compact.ignoredBacklog).toHaveLength(1);
    expect(compact.ignoredBacklog[0]).toEqual({
      fingerprint: "fp-ign333",
      path: "src/c.ts",
      line: 99,
      dimension: "correctness",
      severity: "low",
      category: "nit",
      reason: "winddown-deferred",
      blocking: false,
    });
    expect("comment" in (compact.ignoredBacklog[0] ?? {})).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(compact), "utf8")).toBeLessThan(
      Buffer.byteLength(JSON.stringify(raw), "utf8"),
    );
  });

  test("parseSummaryReportLite reads both deduplicated fingerprints and legacy objects, failing closed on missing keys", () => {
    const compact = compactSummaryReport(sampleReport());
    expect(parseSummaryReportLite(JSON.stringify(compact))).toEqual({
      total: 2,
      unaddressed: [{ fingerprint: "fp-aaa111", path: "src/a.ts" }],
    });

    expect(parseSummaryReportLite(JSON.stringify(sampleReport()))).toEqual({
      total: 2,
      unaddressed: [{ fingerprint: "fp-aaa111", path: "src/a.ts" }],
    });

    // Fail closed when an unaddressed fingerprint is absent from findings.
    expect(
      parseSummaryReportLite(
        JSON.stringify({ ...compact, unaddressed: ["fp-missing"] }),
      ),
    ).toBeNull();

    // A reference to a finding the report says is addressed is inconsistent.
    expect(
      parseSummaryReportLite(
        JSON.stringify({ ...compact, unaddressed: ["fp-bbb222"] }),
      ),
    ).toBeNull();

    // A duplicate reference would count the same work twice.
    expect(
      parseSummaryReportLite(
        JSON.stringify({
          ...compact,
          unaddressed: ["fp-aaa111", "fp-aaa111"],
        }),
      ),
    ).toBeNull();

    // A duplicate finding key makes every later reference ambiguous.
    const raw = sampleReport();
    expect(
      parseSummaryReportLite(
        JSON.stringify({
          ...compact,
          findings: [raw.findings[0], raw.findings[0]],
        }),
      ),
    ).toBeNull();

    // A legacy object whose path disagrees with its finding is inconsistent.
    expect(
      parseSummaryReportLite(
        JSON.stringify({
          ...compact,
          unaddressed: [{ fingerprint: "fp-aaa111", path: "src/other.ts" }],
        }),
      ),
    ).toBeNull();
  });

  test("rebuildSummaryUnaddressed preserves fingerprint arrays and legacy objects while failing closed", () => {
    const byFp = new Map<string, unknown>([
      ["fp-aaa111", { fingerprint: "fp-aaa111", selfInflicted: true }],
    ]);
    expect(rebuildSummaryUnaddressed(["fp-aaa111"], byFp)).toEqual({
      ok: true,
      value: ["fp-aaa111"],
    });
    expect(
      rebuildSummaryUnaddressed([{ fingerprint: "fp-aaa111" }], byFp),
    ).toEqual({
      ok: true,
      value: [{ fingerprint: "fp-aaa111", selfInflicted: true }],
    });
    expect(rebuildSummaryUnaddressed(["fp-unknown"], byFp).ok).toBe(false);
  });
});
