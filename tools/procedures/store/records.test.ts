/**
 * Reading records: closed shapes, bounded sizes, unsanitized text refused,
 * instants canonical, and the cross-field rules a shape cannot state.
 */
import { describe, expect, it } from "bun:test";
import { parseRecord } from "./records.ts";
import {
  bundle,
  checkReport,
  finding,
  GOAL,
  intervention,
  recheck,
  reservation,
  settlement,
  sha,
  study,
  studyCase,
} from "./test-data.ts";

function code(raw: unknown): string | null {
  const parsed = parseRecord(raw);
  return parsed.ok ? null : parsed.failure.code;
}

describe("parseRecord", () => {
  it("reads each record type", () => {
    expect(code(study())).toBeNull();
    expect(code(reservation(sha("s"), "check"))).toBeNull();
    expect(code(bundle(sha("s"), "excerpt"))).toBeNull();
  });

  it("refuses unknown fields, wrong types and a missing version", () => {
    expect(code({ ...study(), extra: 1 })).toBe("invalid-record");
    expect(code({ ...study(), cases: "none" })).toBe("invalid-record");
    expect(code({ type: "study" })).toBe("unsupported-version");
    expect(code({ version: 2, type: "study" })).toBe("unsupported-version");
    expect(code({ version: 1, type: "nonsense" })).toBe("invalid-record");
    expect(code("text")).toBe("invalid-record");
  });

  it("names the field that failed", () => {
    const parsed = parseRecord({ ...study(), repository: 3 });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.failure.reason).toContain("repository");
  });

  it("refuses a token in a known vendor's form, and keeps source that names one", () => {
    const content = (text: string) => parseRecord(bundle("a".repeat(64), text));
    const token = `ghp_${"a1B2".repeat(9)}`;
    for (const text of [
      token,
      `token = "${token}"`,
      `curl -H "Authorization: Bearer ${token}"`,
    ]) {
      const parsed = content(text);
      expect(parsed.ok ? null : parsed.failure.code).toBe("unsanitized");
    }
    // Nested names cost one look at the text, however many there are.
    for (const part of ['token="', "token=a&secret=b&"]) {
      const long = part.repeat(Math.floor(180_000 / part.length));
      expect(content(long).ok).toBe(true);
      expect(content(`${long} ${token}`).ok).toBe(false);
    }
    for (const text of ["token: string;", "tokens: 120", "secret: s.string()"])
      expect(content(text).ok).toBe(true);
  });

  it("refuses a case whose head was committed after the study was sealed", () => {
    const sealed = (headCommitTime: string) =>
      parseRecord(study({ cases: [studyCase("D", { headCommitTime })] })).ok;
    expect(sealed("2026-12-16T00:00:00.000Z")).toBe(true);
    expect(sealed("2026-12-16T00:00:00.001Z")).toBe(false);
  });

  it("takes an input without content exactly when the input was unavailable", () => {
    const withInput = (extra: Record<string, unknown>) => {
      const [first, ...rest] = studyCase("D").inputs as Record<
        string,
        unknown
      >[];
      return parseRecord(
        study({
          cases: [
            studyCase("D", { inputs: [{ ...first, ...extra }, ...rest] }),
          ],
        }),
      ).ok;
    };
    const gone = { coverage: "unavailable", gap: "no archived workflow" };
    expect(withInput({ ...gone, content: null })).toBe(true);
    expect(withInput({ content: null })).toBe(false);
    expect(withInput({ ...gone, content: "a".repeat(64) })).toBe(false);
  });

  it("refuses text that redaction would change", () => {
    const parsed = parseRecord(
      study({
        exclusions: [
          {
            instance: "machine-defaults",
            case: "X",
            reason: "ask someone@example.com",
          },
        ],
      }),
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.failure.code).toBe("unsanitized");
  });

  it("canonicalizes instants and refuses text that is not one", () => {
    const parsed = parseRecord(
      reservation(sha("s"), "check", { startedAt: "2026-12-16T01:00Z" }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.type === "reservation")
      expect(parsed.value.startedAt).toBe("2026-12-16T01:00:00.000Z");
    expect(code(reservation(sha("s"), "check", { startedAt: "soon" }))).toBe(
      "invalid-record",
    );
  });

  it("refuses a date that does not exist", () => {
    for (const sealedAt of [
      "2026-13-45T00:00:00.000Z",
      "2026-02-30T00:00:00.000Z",
    ])
      expect(code(study({ sealedAt }))).toBe("invalid-record");
  });

  it("refuses a recheck measured over time that has not passed, and a probe with no evidence", () => {
    const key = "f1:x|example/app#pr-12";
    const measurement = {
      value: 1,
      unit: "stale-settings",
      window: {
        from: "2026-12-18T00:00:00.000Z",
        to: "2026-12-24T00:00:00.000Z",
      },
      comparable: true,
    };
    expect(
      code(recheck(key, { at: "2026-12-24T00:00:00.000Z", measurement })),
    ).toBeNull();
    expect(
      code(recheck(key, { at: "2026-12-23T00:00:00.000Z", measurement })),
    ).toBe("invalid-record");
    expect(
      code(
        recheck(key, {
          probes: [{ probe: "omission", result: "pass", evidence: [] }],
        }),
      ),
    ).toBe("invalid-record");
  });

  it("holds a goal to a closed, bounded shape", () => {
    const aim = (goal: unknown) => code(intervention("f1:x", { goal }));
    expect(aim(GOAL)).toBeNull();
    expect(aim({ ...GOAL, rawLog: "x" })).toBe("invalid-record");
    expect(aim({ ...GOAL, effect: "x".repeat(3_000) })).toBe("invalid-record");
    expect(aim({ ...GOAL, baseline: { ...GOAL.baseline, note: "x" } })).toBe(
      "invalid-record",
    );
  });

  it("bounds sizes", () => {
    const huge = "x".repeat(100_000);
    expect(
      code(
        settlement(
          sha("s"),
          "check",
          checkReport("D", [finding("A", { claim: huge })]),
        ),
      ),
    ).toBe("invalid-record");
  });

  it("refuses a bundle whose digest is not its content's", () => {
    expect(code(bundle(sha("s"), "excerpt", { digest: sha("other") }))).toBe(
      "digest-mismatch",
    );
  });

  it("refuses a study that contradicts itself", () => {
    expect(code(study({ cases: [studyCase("D"), studyCase("D")] }))).toBe(
      "invalid-record",
    );
    expect(
      code(study({ cases: [studyCase("D", { instance: "unknown" })] })),
    ).toBe("invalid-record");
    const gapless = studyCase("D", {
      inputs: [
        {
          id: "P",
          reader: "r",
          readerVersion: "1",
          repository: "example/app",
          revision: "d1",
          scope: "s",
          observedAt: "2026-12-16T00:00:00.000Z",
          content: sha("p"),
          required: true,
          coverage: "partial",
          gap: null,
        },
      ],
    });
    expect(code(study({ cases: [gapless] }))).toBe("invalid-record");
  });

  it("refuses an incomplete settlement with no reason and a complete one with no report", () => {
    expect(
      code(settlement(sha("s"), "check", null, { outcome: "incomplete" })),
    ).toBe("invalid-record");
    expect(code(settlement(sha("s"), "check", null))).toBe("invalid-record");
    expect(
      code(
        settlement(sha("s"), "check", null, {
          outcome: "incomplete",
          reason: "timeout",
        }),
      ),
    ).toBeNull();
  });

  it("refuses a settlement whose report is for another case or another arm", () => {
    expect(code(settlement(sha("s"), "check", checkReport("E", [])))).toBe(
      "invalid-record",
    );
    expect(
      code(
        settlement(sha("s"), "judge", checkReport("D", [finding("A")]), {
          checkReportDigest: sha("c"),
        }),
      ),
    ).toBe("invalid-record");
  });

  it("refuses duplicate finding ids", () => {
    expect(
      code(
        settlement(
          sha("s"),
          "check",
          checkReport("D", [finding("A"), finding("A")]),
        ),
      ),
    ).toBe("duplicate-finding-id");
  });
});
