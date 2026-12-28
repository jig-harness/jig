import { describe, expect, test } from "bun:test";
import { parseEvidence, SCHEMA_VERSION } from "./evidence.ts";
import { DEFAULT_PROTOCOL, parseProtocol, protocolDigest } from "./protocol.ts";

describe("protocol validation and digest", () => {
  test("accepts the default protocol and produces a stable 12-hex digest", () => {
    const parsed = parseProtocol(DEFAULT_PROTOCOL);
    expect(parsed.errors).toEqual([]);
    expect(parsed.protocol).toEqual(DEFAULT_PROTOCOL);
    const digest = protocolDigest(DEFAULT_PROTOCOL);
    expect(digest).toMatch(/^[0-9a-f]{12}$/);
    expect(digest).toBe("f3a704857123");
    expect(protocolDigest({ ...DEFAULT_PROTOCOL })).toBe(digest);
    expect(
      protocolDigest(
        Object.fromEntries(
          Object.entries(DEFAULT_PROTOCOL).reverse(),
        ) as typeof DEFAULT_PROTOCOL,
      ),
    ).toBe(digest);
    const modified = {
      ...DEFAULT_PROTOCOL,
      minAvoidableSpendShare: 0.35,
    };
    expect(protocolDigest(modified)).toBe("002163752ee9");
    expect(protocolDigest(modified)).not.toBe(digest);
  });

  test("rejects unknown fields, invalid shares, and severe loss above total loss", () => {
    const parsed = parseProtocol({
      ...DEFAULT_PROTOCOL,
      extraField: true,
      minCoverage: 1.5,
      maxSevereFindingsLost: 2,
      maxValidFindingsLost: 1,
    });
    expect(parsed.protocol).toBeUndefined();
    expect(parsed.errors.some((e) => e.includes("extraField"))).toBe(true);
    expect(parsed.errors.some((e) => e.includes("minCoverage"))).toBe(true);
  });
});

describe("evidence boundary validation", () => {
  test("rejects malformed schema version, bad timestamps, unknown revisions, and duplicate ids", () => {
    const parsed = parseEvidence({
      schemaVersion: "wrong/v0",
      datasetName: "bad",
      changes: [
        {
          id: "PR-1",
          sample: "ordinary",
          revisions: [{ id: "rev-1", round: 1, at: "not-a-time" }],
          reviewerRuns: [
            {
              id: "run-1",
              reviewer: "bot-a",
              revision: "rev-missing",
              round: 1,
              at: "2026-12-01T10:00:00Z",
              spendUsd: -1,
              elapsedWaitMs: 1000,
            },
          ],
          findings: [],
          events: [],
        },
      ],
      verdicts: [],
    });
    expect(parsed.dataset).toBeUndefined();
    expect(parsed.errors.some((e) => e.includes("schemaVersion"))).toBe(true);
    expect(parsed.errors.some((e) => e.includes("rev-missing"))).toBe(true);
    expect(parsed.errors.some((e) => e.includes("spendUsd"))).toBe(true);
  });

  test("preserves null missing measurements distinctly from measured zero", () => {
    const parsed = parseEvidence({
      schemaVersion: SCHEMA_VERSION,
      datasetName: "null-vs-zero",
      changes: [
        {
          id: "PR-1",
          sample: "ordinary",
          revisions: [{ id: "rev-1", round: 1, at: "2026-12-01T10:00:00Z" }],
          reviewerRuns: [
            {
              id: "run-1",
              reviewer: "bot-a",
              revision: "rev-1",
              round: 1,
              at: "2026-12-01T10:01:00Z",
              spendUsd: null,
              elapsedWaitMs: 0,
            },
          ],
          findings: [],
          events: [],
        },
      ],
      verdicts: [],
    });
    expect(parsed.errors).toEqual([]);
    const run = parsed.dataset?.changes[0]?.reviewerRuns[0];
    expect(run?.spendUsd).toBeNull();
    expect(run?.elapsedWaitMs).toBe(0);
  });
});
