import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { settled } from "../pilot/test-pilot.ts";
import {
  byRank,
  caseNameOf,
  type Eligibility,
  type SelectInput,
  selectCases,
} from "./select.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
/** The head of change `n` of a made-up range, oldest first. */
const head = (n: number) => sha(`change ${n}`).slice(0, 40);

const eligible: Eligibility = {
  state: "eligible",
  scope: "repository",
  basis: "simulated",
  reason: null,
};
const excluded = (reason: string): Eligibility => ({
  ...eligible,
  state: "excluded",
  reason,
});

const change = (n: number, eligibility = eligible) => ({
  head: head(n),
  base: n === 0 ? "f".repeat(40) : head(n - 1),
  at: "2026-11-01T00:00:00.000Z",
  eligibility,
});

/** Select from `count` changes that are all eligible, but for `over`. */
function input(count: number, over: Partial<SelectInput> = {}): SelectInput {
  return {
    instance: "service-tests",
    seed: "pilot-v1",
    sample: 30,
    changes: Array.from({ length: count }, (_, n) => change(n)),
    development: [],
    known: {
      instance: "service-tests",
      incidents: [],
      clean: [],
      controls: [],
    },
    exclude: [],
    controls: [],
    areasOf: () => "tooling",
    ...over,
  };
}

const select = (given: SelectInput) => settled(selectCases(given));
const heads = (given: SelectInput) =>
  select(given).cases.map((one) => one.head);

/** The order the protocol gives: by the digest of `<seed>/<instance>/<head>`. */
const ranked = (count: number, instance = "service-tests") =>
  Array.from({ length: count }, (_, n) => head(n)).toSorted((a, b) =>
    sha(`pilot-v1/${instance}/${a}`) < sha(`pilot-v1/${instance}/${b}`)
      ? -1
      : 1,
  );

describe("the ordinary sample", () => {
  test("is the first of the changes by the digest of seed, instance and head", () => {
    expect(heads(input(40))).toEqual(ranked(40).slice(0, 30));
    expect(heads(input(40, { instance: "machine-defaults" }))).toEqual(
      ranked(40, "machine-defaults").slice(0, 30),
    );
  });

  test("is all of them when there are fewer", () => {
    expect(heads(input(7))).toEqual(ranked(7));
  });

  test("breaks a tie by the head", () => {
    const at = (rank: string, name: string) => ({ rank, head: name });
    expect(
      [at("1", "c"), at("0", "z"), at("1", "a"), at("1", "b")]
        .toSorted(byRank)
        .map((one) => one.head),
    ).toEqual(["z", "a", "b", "c"]);
  });

  test("keeps a change nobody could judge in the pool, marked", () => {
    const reason = "git gave no answer in time";
    const unknown: Eligibility = { ...eligible, state: "unknown", reason };
    const given = input(3);
    const { cases, counts, unread } = select({
      ...given,
      changes: [change(0), change(1, unknown), change(2)],
    });
    expect(cases).toHaveLength(3);
    expect(counts).toMatchObject({ eligible: 2, unknown: 1 });
    expect(unread).toEqual([{ case: caseNameOf(head(1)), reason }]);
    expect(cases.find((one) => one.head === head(1))?.eligibility).toBe(
      "unknown",
    );
  });
});

describe("an exclusion", () => {
  test("carries its reason, comes before ranking, and is never replaced", () => {
    const given = input(5, {
      exclude: [
        {
          instance: "service-tests",
          head: head(3),
          reason: "somebody asked for a full run",
        },
        { instance: "machine-defaults", head: head(1), reason: "another's" },
      ],
      development: [head(4)],
    });
    const { cases, exclusions, counts } = select({
      ...given,
      changes: [
        change(0, excluded("no changed path matches")),
        ...given.changes.slice(1),
      ],
    });
    expect(cases.map((one) => one.head).toSorted()).toEqual(
      [head(1), head(2)].toSorted(),
    );
    expect(exclusions.map((one) => [one.head, one.reason])).toEqual([
      [head(0), "no changed path matches"],
      [head(3), "somebody asked for a full run"],
      [head(4), "a change the procedures were developed on"],
    ]);
    expect(counts).toMatchObject({ changes: 5, excluded: 3, ordinary: 2 });
  });

  test("of a change outside the range stops the study, since a misspelled one would exclude nothing", () => {
    const outside = "e".repeat(40);
    for (const over of [
      { development: [outside] },
      {
        exclude: [{ instance: "service-tests", head: outside, reason: "x" }],
      },
      {
        known: {
          instance: "service-tests",
          incidents: [outside],
          clean: [],
          controls: [],
        },
      },
    ])
      expect(selectCases(input(3, over))).toMatchObject({
        ok: false,
        failure: { code: "selection" },
      });
  });
});

describe("incidents and their controls", () => {
  const known = (incidents: number[], clean: number[]) => ({
    instance: "service-tests",
    incidents: incidents.map(head),
    clean: clean.map(head),
    controls: [],
  });
  /** The cohorts of the cases after the ordinary ones, with the change each is. */
  const after = (given: SelectInput) => {
    const { cases } = select(given);
    const index = new Map(given.changes.map((one, n) => [one.head, n]));
    return cases
      .filter(({ cohort }) => cohort !== "ordinary")
      .map(({ cohort, head: at }) => `${cohort} ${index.get(at)}`);
  };

  test("run after the ordinary pairs, oldest first, each incident before its control", () => {
    const given = input(10, { known: known([8, 5], [2, 4, 7]) });
    expect(after(given)).toEqual([
      "incident 5",
      "control 4",
      "incident 8",
      "control 7",
      "control 2",
    ]);
    const cohorts = select(given).cases.map(({ cohort }) => cohort);
    expect(cohorts.lastIndexOf("ordinary")).toBeLessThan(
      cohorts.indexOf("incident"),
    );
  });

  test("take the nearest earlier clean change with the same areas, each once", () => {
    const areas = (at: string) =>
      [head(4), head(1), head(5), head(6)].includes(at) ? "a b" : "a";
    const given = input(10, {
      known: known([5, 6], [1, 3, 4, 9]),
      areasOf: areas,
    });
    // 4 is nearest to 5, 3 has other areas, 9 is later, and 1 is left for 6.
    expect(after(given)).toEqual([
      "incident 5",
      "control 4",
      "incident 6",
      "control 1",
      "control 3",
      "control 9",
    ]);
  });

  test("pass over a clean change the procedure has nothing to say about", () => {
    const changes = Array.from({ length: 6 }, (_, n) =>
      change(n, n === 3 ? excluded("its run was held back") : eligible),
    );
    const given = input(6, { changes, known: known([4], [1, 3]) });
    expect(after(given)).toEqual(["incident 4", "control 1"]);
  });

  test("leave out an incident or a control the procedure has nothing to say about, with its reason", () => {
    const changes = Array.from({ length: 6 }, (_, n) =>
      change(
        n,
        n === 1 || n === 2
          ? excluded("its run was held back by a label")
          : eligible,
      ),
    );
    const control = {
      head: "d".repeat(40),
      base: "c".repeat(40),
      at: "2026-11-01T00:00:00.000Z",
      eligibility: excluded("its run repeated another run's result"),
    };
    const given = input(6, {
      changes,
      known: known([2], []),
      controls: [control],
    });
    const { cases, exclusions, counts } = select(given);
    expect(after(given)).toEqual([]);
    expect(exclusions.map((one) => [one.head, one.reason])).toEqual([
      [head(1), "its run was held back by a label"],
      [head(2), "its run was held back by a label"],
      [control.head, "its run repeated another run's result"],
    ]);
    expect(counts).toMatchObject({ incidents: 0, controls: 0 });
    expect(cases).toHaveLength(4);
  });

  test("are marked when nothing matches, and every clean change is set aside as a control", () => {
    const given = input(6, {
      known: known([2], [4]),
    });
    const { unmatched, cases, counts } = select(given);
    expect(unmatched).toEqual([caseNameOf(head(2))]);
    expect(counts).toMatchObject({
      incidents: 1,
      matched: 0,
      controls: 1,
    });
    expect(cases.find((one) => one.head === head(4))?.cohort).toBe("control");
    expect(
      cases
        .filter(({ cohort }) => cohort === "ordinary")
        .some((one) => one.head === head(4)),
    ).toBe(false);
  });

  test("set aside clean changes even when an incident takes another", () => {
    const given = input(8, {
      known: known([6], [1, 3]),
      areasOf: (at) => ([head(3), head(6)].includes(at) ? "a b" : "a"),
    });
    const { cases } = select(given);
    expect(
      cases
        .filter(({ cohort }) => cohort === "control")
        .map(({ head: at, matches }) => [at, matches]),
    ).toEqual([
      [head(3), caseNameOf(head(6))],
      [head(1), null],
    ]);
    expect(
      cases.some((one) => one.cohort === "ordinary" && one.head === head(1)),
    ).toBe(false);
  });

  test("name the incident a control belongs to", () => {
    const { cases } = select(input(6, { known: known([3], [1]) }));
    expect(cases.find((one) => one.head === head(1))).toMatchObject({
      cohort: "control",
      matches: caseNameOf(head(3)),
    });
  });
});

describe("extra controls", () => {
  test("run last, in the given order, and are taken out of the ordinary sample", () => {
    const elsewhere = { ...change(0), head: "d".repeat(40) };
    const given = input(4, { controls: [elsewhere, change(2)] });
    const { cases, counts } = select(given);
    expect(cases.slice(-2).map((one) => [one.cohort, one.head])).toEqual([
      ["control", elsewhere.head],
      ["control", head(2)],
    ]);
    expect(counts).toMatchObject({ ordinary: 3, controls: 2 });
  });
});

test("a case is named after its head and says nothing of its cohort", () => {
  const { cases } = select(
    input(8, {
      known: {
        instance: "service-tests",
        incidents: [head(5)],
        clean: [head(1)],
        controls: [],
      },
    }),
  );
  for (const one of cases) expect(one.case).toBe(`c-${one.head.slice(0, 16)}`);
});
