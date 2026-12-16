import { describe, expect, it } from "bun:test";
import { selectSample } from "./cases.ts";
import {
  DESCRIPTION_AT,
  LATER_AT,
  MERGED_AT,
  REVIEW_AT,
  contextOf,
  diffOf,
  headOf,
  idOf,
  rawCase,
} from "./test-cases.ts";

describe("cases.ts", () => {
  it("includes delegated-merge candidates whose eligibility is known, ordinary and known examples", () => {
    const sample = selectSample([
      rawCase({ number: 1 }),
      rawCase({ number: 2, delegatedMerge: false }),
      rawCase({ number: 3, known: true }),
    ]);
    expect(sample.cases).toHaveLength(3);
    expect(sample.missing).toHaveLength(0);
    expect(sample.counts).toMatchObject({
      candidates: 3,
      included: 3,
      excluded: 0,
      eligible: 2,
      ineligible: 1,
      knownExamples: 1,
      ordinary: 2,
      unknownEligibility: 0,
    });
    expect(sample.cases.map((c) => c.eligibility)).toEqual([
      "eligible",
      "ineligible",
      "eligible",
    ]);
  });

  it("matches the description version in effect at the matched head and time", () => {
    const number = 7;
    const head = headOf(number);
    const sample = selectSample([
      rawCase({
        number,
        descriptions: [
          { head, at: DESCRIPTION_AT, text: "Before the change." },
          { head, at: MERGED_AT, text: "At the merge time." },
        ],
      }),
    ]);
    expect(sample.cases[0]?.description.text).toBe("At the merge time.");
    expect(sample.cases[0]?.description.at).toBe(Date.parse(MERGED_AT));
    expect(sample.editedLater).toEqual([]);
  });

  it("uses the pre-change version and reports a later edit, never substituting it", () => {
    const number = 8;
    const head = headOf(number);
    const sample = selectSample([
      rawCase({
        number,
        descriptions: [
          { head, at: DESCRIPTION_AT, text: "Adds a guard." },
          { head, at: LATER_AT, text: "A later misleading rewrite." },
        ],
      }),
    ]);
    expect(sample.cases).toHaveLength(1);
    expect(sample.cases[0]?.description.text).toBe("Adds a guard.");
    expect(sample.editedLater).toEqual([idOf(number)]);
    expect(sample.counts.editedLater).toBe(1);
  });

  it("excludes a case whose only description version is a later edit", () => {
    const number = 9;
    const head = headOf(number);
    const sample = selectSample([
      rawCase({
        number,
        descriptions: [{ head, at: LATER_AT, text: "Only a later edit." }],
      }),
    ]);
    expect(sample.cases).toHaveLength(0);
    expect(sample.missing[0]).toMatchObject({
      case: idOf(number),
      code: "description",
    });
    expect(sample.missing[0]?.detail).toContain("later edited description");
    expect(sample.missing[0]?.detail).toContain("never substituted");
    expect(sample.editedLater).toEqual([idOf(number)]);
  });

  it("excludes a case whose description version names another head", () => {
    const sample = selectSample([
      rawCase({
        number: 10,
        descriptions: [
          { head: headOf(99), at: DESCRIPTION_AT, text: "Other head." },
        ],
      }),
    ]);
    expect(sample.cases).toHaveLength(0);
    expect(sample.missing[0]?.detail).toContain("no description version names");
  });

  it("excludes a case with unknown delegated-merge eligibility and counts it", () => {
    const sample = selectSample([
      rawCase({ number: 11, delegatedMerge: null }),
    ]);
    expect(sample.cases).toHaveLength(0);
    expect(sample.missing[0]).toMatchObject({
      case: idOf(11),
      code: "eligibility-unknown",
    });
    expect(sample.counts.unknownEligibility).toBe(1);
  });

  it("requires a review on the same head at or before the change", () => {
    const number = 12;
    const head = headOf(number);
    const before = selectSample([
      rawCase({
        number,
        reviews: [{ head, at: REVIEW_AT, body: "Reviewed." }],
      }),
    ]);
    expect(before.cases).toHaveLength(1);
    expect(before.cases[0]?.reviews[0]?.head).toBe(head);

    const otherHead = selectSample([
      rawCase({
        number,
        reviews: [{ head: headOf(98), at: REVIEW_AT, body: "Other head." }],
      }),
    ]);
    expect(otherHead.cases).toHaveLength(0);
    expect(otherHead.missing[0]?.code).toBe("review");
    expect(otherHead.missing[0]?.detail).toContain("merged head");

    const later = selectSample([
      rawCase({
        number,
        reviews: [{ head, at: LATER_AT, body: "After the change." }],
      }),
    ]);
    expect(later.cases).toHaveLength(0);
    expect(later.missing[0]?.detail).toContain("after the change");
  });

  it("reports malformed description, review and merged-time entries even beside readable ones", () => {
    const number = 20;
    const head = headOf(number);
    const sample = selectSample([
      rawCase({
        number,
        descriptions: [
          { head, at: DESCRIPTION_AT, text: "Readable." },
          { head, at: LATER_AT, text: null },
        ],
        reviews: [
          { head, at: REVIEW_AT, body: "Reviewed." },
          { head, at: "not a date", body: "Broken." },
        ],
      }),
    ]);
    expect(sample.cases).toHaveLength(0);
    expect(sample.missing.map((entry) => entry.code).sort()).toEqual([
      "description",
      "review",
    ]);
    expect(
      sample.missing.every((entry) => entry.detail.includes("malformed")),
    ).toBe(true);

    const time = selectSample([
      rawCase({
        number: 21,
        mergedAt: "not a date",
        closedAt: MERGED_AT,
      }),
    ]);
    expect(time.cases).toHaveLength(0);
    expect(time.missing[0]).toMatchObject({ code: "time" });
    expect(time.missing[0]?.detail).toContain("malformed");
  });

  it("counts eligibility for excluded candidates as well as included ones", () => {
    const number = 22;
    const head = headOf(number);
    const sample = selectSample([
      rawCase({
        number,
        descriptions: [{ head, at: LATER_AT, text: "Only a later edit." }],
      }),
    ]);
    expect(sample.cases).toHaveLength(0);
    expect(sample.counts).toMatchObject({
      candidates: 1,
      included: 0,
      excluded: 1,
      eligible: 1,
      ineligible: 0,
      unknownEligibility: 0,
    });
  });

  it("uses the closed time for a candidate merged by no one", () => {
    const number = 13;
    const head = headOf(number);
    const sample = selectSample([
      rawCase({
        number,
        mergedAt: null,
        closedAt: MERGED_AT,
        descriptions: [{ head, at: DESCRIPTION_AT, text: "Closed change." }],
        reviews: [{ head, at: REVIEW_AT, body: "Reviewed." }],
      }),
    ]);
    expect(sample.cases).toHaveLength(1);
    expect(sample.cases[0]?.merged).toBe(false);
    expect(sample.cases[0]?.at).toBe(Date.parse(MERGED_AT));
  });

  it("reports the issue text and acceptance criteria missing", () => {
    const sample = selectSample([rawCase({ number: 14, issue: null })]);
    expect(sample.cases).toHaveLength(0);
    expect(sample.missing[0]?.code).toBe("issue");
  });

  it("reports a missing or malformed diff", () => {
    const missing = selectSample([rawCase({ number: 15, diff: null })]);
    expect(missing.cases).toHaveLength(0);
    expect(missing.missing[0]?.code).toBe("diff");

    const malformed = selectSample([
      rawCase({
        number: 16,
        diff: [
          "diff --git a/src/orders.ts b/src/orders.ts",
          "--- a/src/orders.ts",
          "+++ b/src/orders.ts",
          "@@ bad header",
          " const a = 1;",
        ].join("\n"),
      }),
    ]);
    expect(malformed.cases).toHaveLength(0);
    expect(malformed.missing[0]?.code).toBe("diff");
    expect(malformed.missing[0]?.detail).toContain("malformed hunk header");
  });

  it("counts the change size in added and removed lines", () => {
    const sample = selectSample([rawCase({ number: 17, diff: diffOf(7) })]);
    expect(sample.cases[0]?.size).toBe(7);
  });

  it("keeps a well-formed case with bounded context and issues", () => {
    const sample = selectSample([
      rawCase({
        number: 18,
        context: [{ path: "src/orders.ts", text: contextOf(3) }],
      }),
    ]);
    expect(sample.cases).toHaveLength(1);
    expect(sample.cases[0]?.context).toEqual([
      { path: "src/orders.ts", text: contextOf(3) },
    ]);
    expect(sample.cases[0]?.issue.acceptanceCriteria).toEqual([
      "An empty order returns zero.",
    ]);
  });

  it("reports every reason a case is left out", () => {
    const sample = selectSample([
      rawCase({
        number: 19,
        delegatedMerge: null,
        reviews: [],
        issue: null,
      }),
    ]);
    expect(sample.missing.map((entry) => entry.code).sort()).toEqual([
      "eligibility-unknown",
      "issue",
      "review",
    ]);
    expect(sample.counts.excluded).toBe(1);
  });

  it("leaves out every record of a repeated pull request", () => {
    const sample = selectSample([rawCase(), rawCase()]);
    expect(sample.cases).toHaveLength(0);
    expect(sample.missing.map((entry) => entry.code)).toEqual([
      "duplicate",
      "duplicate",
    ]);
  });

  it("treats a review without a text body as malformed", () => {
    const sample = selectSample([
      rawCase({
        reviews: [{ head: headOf(1), at: REVIEW_AT, body: 7 }],
      }),
    ]);
    expect(sample.cases).toHaveLength(0);
    expect(sample.missing[0]?.detail).toContain("malformed");
  });
});
