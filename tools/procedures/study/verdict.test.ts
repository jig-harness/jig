import { describe, expect, test } from "bun:test";
import { NO_EFFECTS } from "./score.ts";
import { decide, decideOver, decidingBasis, type Measured } from "./verdict.ts";

const CRITERIA = {
  minimum_pairs: 20,
  most_introduced_alarms: 1,
  least_additions: 2,
};

/** Twenty complete, graded pairs with two confirmed additions, but for `over`. */
const measured = (
  effects: Partial<Measured["effects"]> = {},
  over: Partial<Measured> = {},
): Measured => ({
  stopped: null,
  complete: 20,
  unpacked: 0,
  ungraded: 0,
  effects: { ...NO_EFFECTS, gains: 2, ...effects },
  ...over,
});

const verdictOf = (given: Measured) => {
  const { verdict, rule } = decide(given, CRITERIA);
  return `${rule} ${verdict}`;
};

describe("rule 1, missing evidence", () => {
  test("19 complete pairs are too few and 20 are enough", () => {
    expect(verdictOf(measured({}, { complete: 19 }))).toBe(
      "1 collect-evidence",
    );
    expect(verdictOf(measured({}, { complete: 20 }))).toBe(
      "3 evaluate-judge-further",
    );
  });
  test("a stop, one missing grade or one unknown difference each call for more", () => {
    expect(
      verdictOf(measured({}, { stopped: "its grant was withdrawn" })),
    ).toBe("1 collect-evidence");
    expect(verdictOf(measured({}, { ungraded: 1 }))).toBe("1 collect-evidence");
    expect(verdictOf(measured({}, { unpacked: 1 }))).toBe("1 collect-evidence");
    expect(verdictOf(measured({ unknownDifferences: 1 }))).toBe(
      "1 collect-evidence",
    );
  });
  test("comes before a loss, and names each reason", () => {
    const { verdict, reasons } = decide(
      measured({ losses: 1, unknownDifferences: 2 }, { complete: 3 }),
      CRITERIA,
    );
    expect(verdict).toBe("collect-evidence");
    expect(reasons).toHaveLength(2);
  });
  test("what both reports hold may be unknown", () => {
    const retained = { confirmed: 0, refuted: 4, unknown: 5 };
    expect(verdictOf(measured({ retained }))).toBe("3 evaluate-judge-further");
  });
});

describe("rule 2, harm", () => {
  test("one valid loss keeps checks alone", () => {
    expect(verdictOf(measured({ losses: 1, gains: 9 }))).toBe("2 checks-alone");
  });
  test("one introduced alarm is tolerated and two are not", () => {
    expect(verdictOf(measured({ introduced: 1, avoided: 1 }))).toBe(
      "3 evaluate-judge-further",
    );
    expect(verdictOf(measured({ introduced: 2, avoided: 9 }))).toBe(
      "2 checks-alone",
    );
  });
});

describe("rule 3, yield", () => {
  test("one confirmed addition is too few and two are enough", () => {
    expect(verdictOf(measured({ gains: 1 }))).toBe("3 checks-alone");
    expect(verdictOf(measured({ gains: 2 }))).toBe("3 evaluate-judge-further");
  });
  test("fewer avoided than introduced alarms keep checks alone", () => {
    expect(verdictOf(measured({ introduced: 1, avoided: 0 }))).toBe(
      "3 checks-alone",
    );
  });
});

describe("two bases", () => {
  const basis = (name: string, complete: number) => ({ basis: name, complete });

  test("the one with more complete pairs decides", () => {
    const simulated = basis("simulated", 21);
    expect(decidingBasis([basis("event-verified", 20), simulated])).toBe(
      simulated,
    );
  });
  test("what speaks against the judge counts from the smaller one too, and what speaks for it does not", () => {
    const over = (
      small: Partial<Measured["effects"]>,
      large: Partial<Measured["effects"]> = {},
      more: Partial<Measured> = {},
    ) => {
      const bases = [
        { ...measured(large, { complete: 21 }), basis: "simulated" },
        {
          ...measured({ gains: 0, ...small }, { complete: 5, ...more }),
          basis: "event-verified",
        },
      ];
      const made = decideOver(bases, CRITERIA);
      return `${made?.rule} ${made?.verdict} ${made?.basis}`;
    };
    expect(over({})).toBe("3 evaluate-judge-further simulated");
    expect(over({ losses: 1 })).toBe("2 checks-alone simulated");
    expect(over({ introduced: 1 }, { introduced: 1, avoided: 2 })).toBe(
      "2 checks-alone simulated",
    );
    expect(over({ unknownDifferences: 1 })).toBe(
      "1 collect-evidence simulated",
    );
    expect(over({}, {}, { ungraded: 1 })).toBe("1 collect-evidence simulated");
    expect(over({}, {}, { unpacked: 1 })).toBe("1 collect-evidence simulated");
    expect(over({ gains: 9 }, { gains: 1 })).toBe("3 checks-alone simulated");
    expect(decideOver([], CRITERIA)).toBeNull();
  });
  test("of two with as many, the verified one does", () => {
    const verified = basis("event-verified", 20);
    expect(decidingBasis([basis("simulated", 20), verified])).toBe(verified);
  });
});
