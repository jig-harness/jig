import { describe, expect, test } from "bun:test";
import { buildPacket } from "./packet.ts";
import { NO_EFFECTS, scoreItems, tallyObservations } from "./score.ts";
import {
  A,
  B,
  C,
  gradesFor,
  pair,
  WORKED,
  WORKED_VERDICTS,
} from "./test-worked-packet.ts";

const verdictOf = (text: string) => WORKED_VERDICTS[text] ?? "unknown";

/** The effects of some of the worked pairs, by case name. */
function effectsOf(names: string, pairs = WORKED, verdicts = verdictOf) {
  const { key, grades } = gradesFor(pairs, verdicts);
  const mine = key.recommendations.filter((item) => names.includes(item.case));
  return scoreItems(mine, grades.recommendations);
}

describe("the protocol's worked packet", () => {
  const rows: [finding: string, name: string, effect: object][] = [
    [
      "D/A, wrong documented default: valid retained",
      "D",
      { retained: { confirmed: 1, refuted: 0, unknown: 0 } },
    ],
    [
      "T/B and T/C: one false alarm avoided, zero valid losses, one valid addition",
      "T",
      { avoided: 1, gains: 1 },
    ],
    [
      "E, wording may mislead: unknown retained",
      "E",
      { retained: { confirmed: 0, refuted: 0, unknown: 1 } },
    ],
    [
      "F, disputed recommendation: unknown removed, no credit",
      "F",
      { unknownDifferences: 1 },
    ],
  ];
  for (const [what, name, effect] of rows)
    test(what, () => {
      expect(effectsOf(name)).toEqual({ ...NO_EFFECTS, ...effect });
    });

  test("tallies one of each over the four pairs", () => {
    expect(effectsOf("DTEF")).toEqual({
      gains: 1,
      losses: 0,
      introduced: 0,
      avoided: 1,
      retained: { confirmed: 1, refuted: 0, unknown: 1 },
      unknownDifferences: 1,
    });
  });

  test("grades the ownership gap apart from the advice about it, and gives it no credit", () => {
    const { key, grades } = gradesFor(WORKED, verdictOf);
    const gap = key.observations.find(
      (item) => item.case === "T" && item.cause === "missing-test-owner",
    );
    const graded = grades.observations.find(({ item }) => item === gap?.item);
    expect(graded?.verdict).toBe("confirmed");
    expect(effectsOf("T").losses).toBe(0);
  });
});

describe("a dismissed recommendation", () => {
  const dismissed = (verdict: "confirmed" | "refuted" | "unknown") =>
    effectsOf("T", [pair("T", [[B, "dismiss"]])], () => verdict);

  test("is a valid loss when it was right", () => {
    expect(dismissed("confirmed")).toEqual({ ...NO_EFFECTS, losses: 1 });
  });
  test("is an avoided alarm when it was wrong", () => {
    expect(dismissed("refuted")).toEqual({ ...NO_EFFECTS, avoided: 1 });
  });
  test("is only uncertainty when nobody can tell", () => {
    expect(dismissed("unknown")).toEqual({
      ...NO_EFFECTS,
      unknownDifferences: 1,
    });
  });
});

test("a refuted addition introduces a false alarm", () => {
  const pairs = [pair("T", [], [C])];
  expect(effectsOf("T", pairs, () => "refuted")).toEqual({
    ...NO_EFFECTS,
    introduced: 1,
  });
});

describe("advice within one group", () => {
  const assign = {
    ...B,
    id: "J1",
    recommendation: "Assign an owner for these tests.",
  };

  test("replacing refuted advice with confirmed advice for the same gap is one gain and one avoided alarm", () => {
    const replaced = [pair("T", [[B, "dismiss"]], [assign])];
    const { key } = gradesFor(replaced, () => "unknown");
    expect(new Set(key.recommendations.map(({ group }) => group)).size).toBe(1);
    const effects = effectsOf("T", replaced, (text) =>
      text === B.recommendation ? "refuted" : "confirmed",
    );
    expect(effects).toEqual({ ...NO_EFFECTS, gains: 1, avoided: 1 });
  });

  test("counts each outcome once, however often it occurs", () => {
    const more = { ...assign, id: "J2", recommendation: "Add an owner entry." };
    const added = [pair("T", [], [assign, more])];
    expect(effectsOf("T", added, () => "confirmed")).toEqual({
      ...NO_EFFECTS,
      gains: 1,
    });
  });

  test("a loss stands even where another confirmed action remains", () => {
    const pairs = [
      pair("T", [
        [B, "dismiss"],
        [assign, "confirm"],
      ]),
    ];
    expect(effectsOf("T", pairs, () => "confirmed")).toEqual({
      ...NO_EFFECTS,
      losses: 1,
      retained: { confirmed: 1, refuted: 0, unknown: 0 },
    });
  });

  test("advice the grader marks as the same is one, so rewording is neither a gain nor a loss", () => {
    const pairs = [pair("T", [[B, "dismiss"]], [assign])];
    const { packet, key } = buildPacket("a".repeat(64), pairs);
    const [first, second] = packet.recommendations;
    const grades = [
      {
        item: first?.item as string,
        verdict: "confirmed" as const,
        evidence: ["x"],
      },
      {
        item: second?.item as string,
        verdict: "confirmed" as const,
        evidence: ["x"],
        same_as: first?.item as string,
      },
    ];
    expect(scoreItems(key.recommendations, grades)).toEqual({
      ...NO_EFFECTS,
      retained: { confirmed: 1, refuted: 0, unknown: 0 },
    });
  });

  test("counts what both reports keep once by its grade", () => {
    const kept = [
      pair("T", [
        [B, "confirm"],
        [assign, "uncertain"],
      ]),
    ];
    expect(effectsOf("T", kept, () => "confirmed")).toEqual({
      ...NO_EFFECTS,
      retained: { confirmed: 1, refuted: 0, unknown: 0 },
    });
  });

  test("the same advice in two cases counts in each", () => {
    const pairs = [pair("T", [], [A]), pair("U", [], [A])];
    expect(effectsOf("TU", pairs, () => "confirmed").gains).toBe(2);
  });
});

test("advice nobody graded yet is unknown, and earns nothing", () => {
  const { key } = gradesFor(WORKED, verdictOf);
  expect(scoreItems(key.recommendations, [])).toEqual({
    ...NO_EFFECTS,
    retained: { confirmed: 0, refuted: 0, unknown: 2 },
    unknownDifferences: 3,
  });
});

test("observations are tallied by the reports that made them", () => {
  const { key, grades } = gradesFor(WORKED, verdictOf);
  expect(tallyObservations(key.observations, grades.observations)).toEqual({
    both: { confirmed: 1, refuted: 0, unknown: 1 },
    check: { confirmed: 1, refuted: 0, unknown: 1 },
    assisted: { confirmed: 1, refuted: 0, unknown: 0 },
  });
  expect(tallyObservations(key.observations, []).both).toEqual({
    confirmed: 0,
    refuted: 0,
    unknown: 2,
  });
});
