import { describe, expect, it } from "bun:test";
import { DEFAULT_PROTOCOL, digest, parseProtocol } from "./protocol.ts";

describe("the protocol", () => {
  it("digests every declared threshold", () => {
    const base = digest(DEFAULT_PROTOCOL);
    const edited = {
      ...DEFAULT_PROTOCOL,
      candidate: { ...DEFAULT_PROTOCOL.candidate, minLines: 4 },
    };
    expect(digest(edited)).not.toBe(base);
    const window = { ...DEFAULT_PROTOCOL, windowDays: 30 };
    expect(digest(window)).not.toBe(base);
    const fallback = { ...DEFAULT_PROTOCOL, repairTypes: ["fix", "bug"] };
    expect(digest(fallback)).not.toBe(base);
  });

  it("is stable when nothing changes", () => {
    expect(digest(DEFAULT_PROTOCOL)).toBe(
      digest(structuredClone(DEFAULT_PROTOCOL)),
    );
  });

  it("replaces the default as a whole and names every wrong field", () => {
    const missing = parseProtocol({ windowDays: 28 });
    expect(missing.protocol).toBeUndefined();
    expect(missing.errors.some((e) => e.includes("secondWindowDays"))).toBe(
      true,
    );
    const extra = parseProtocol({ ...DEFAULT_PROTOCOL, extra: 1 });
    expect(extra.errors).toContain("extra: not a protocol field");
    const badShare = parseProtocol({
      ...DEFAULT_PROTOCOL,
      candidate: { ...DEFAULT_PROTOCOL.candidate, minShare: 2 },
    });
    expect(badShare.errors).toContain(
      "candidate.minShare: must be a share, 0 to 1",
    );
  });

  it("rejects inherited prototype property names as protocol fields", () => {
    const withCtor = parseProtocol({
      ...DEFAULT_PROTOCOL,
      constructor: "bad",
      candidate: { ...DEFAULT_PROTOCOL.candidate, toString: "bad" },
    });
    expect(withCtor.protocol).toBeUndefined();
    expect(withCtor.errors).toContain("constructor: not a protocol field");
    expect(withCtor.errors).toContain(
      "candidate.toString: not a protocol field",
    );
  });

  it("validates regex syntax for both repair and mechanical title patterns", () => {
    const badRepair = parseProtocol({
      ...DEFAULT_PROTOCOL,
      repairTitlePatterns: ["[unclosed"],
    });
    expect(badRepair.protocol).toBeUndefined();
    expect(badRepair.errors).toContain(
      "repairTitlePatterns[0]: is not a valid pattern",
    );
    const badMechanical = parseProtocol({
      ...DEFAULT_PROTOCOL,
      mechanical: {
        ...DEFAULT_PROTOCOL.mechanical,
        titlePatterns: ["(unclosed"],
      },
    });
    expect(badMechanical.protocol).toBeUndefined();
    expect(badMechanical.errors).toContain(
      "mechanical.titlePatterns[0]: is not a valid pattern",
    );
  });

  it("rejects whitespace-only entries in string lists", () => {
    const blank = parseProtocol({
      ...DEFAULT_PROTOCOL,
      repairTypes: ["   "],
    });
    expect(blank.protocol).toBeUndefined();
    expect(blank.errors).toContain(
      "repairTypes[0]: must be a non-empty string",
    );
  });

  it("checks relations between the declared values", () => {
    const second = parseProtocol({
      ...DEFAULT_PROTOCOL,
      secondWindowDays: 40,
    });
    expect(second.errors).toContain(
      "secondWindowDays: must not exceed windowDays",
    );
    const bands = parseProtocol({
      ...DEFAULT_PROTOCOL,
      sizeBands: { smallMaxLines: 100, mediumMaxLines: 10 },
    });
    expect(bands.errors).toContain(
      "sizeBands: smallMaxLines must be under mediumMaxLines",
    );
    const within = parseProtocol({
      ...DEFAULT_PROTOCOL,
      candidate: { ...DEFAULT_PROTOCOL.candidate, withinDays: 40 },
    });
    expect(within.errors).toContain(
      "candidate.withinDays: must not exceed windowDays",
    );
  });

  it("accepts a complete replacement", () => {
    const edited = {
      ...DEFAULT_PROTOCOL,
      windowDays: 21,
      secondWindowDays: 7,
      candidate: { minLines: 5, minShare: 0.4, withinDays: 10 },
    };
    const parsed = parseProtocol(edited);
    expect(parsed.errors).toEqual([]);
    expect(parsed.protocol).toEqual(edited);
  });
});
