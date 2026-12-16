/** What the code of one revision does with a setting, observed in this host's own sandbox. */
import { describe, expect, test } from "bun:test";
import { Defect, failed, ok } from "../../../plugin/shared/outcome.ts";
import type { CheckRunner, RunnerCode } from "../contract.ts";
import type { ReaderResult } from "../readers.ts";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import { settingBehaviorReader } from "./settings-behavior.ts";
import type { MappedSetting } from "./settings-map.ts";
import {
  caseInput,
  change,
  CONSUMER,
  CONSUMER_SOURCE,
  type Files,
  READER,
  READER_SOURCE,
  REFERENCE,
  reference,
  settingMap,
  withHistory,
} from "./test-settings.ts";

const { confinedTest, runner } = await confinementSuite("setting behaviour");
const MAP = settingMap();

function observe(
  by: CheckRunner,
  head: Files,
  base: Files = {},
  map: readonly MappedSetting[] = MAP,
): Promise<ReaderResult> {
  const comparison = change(base, head);
  const reader = settingBehaviorReader(by, map);
  return withHistory(comparison, (history) =>
    reader.read(history, caseInput(comparison)),
  );
}

/** A head that covers one setting by its entry. */
const entry = (name: string, said: string): Files => ({
  [REFERENCE]: reference({ [name]: said }),
});

/** A head that covers every setting by the reader. */
const reads = (source: string): Files => ({ [READER]: source });

const READ_BY = "src/lib/review-config.ts reviewSettings";
const USED_BY = "src/review.ts reviewed";
const TWICE = "first reviews, 5h later reviews";
const ONCE = "first reviews, 5h later does nothing";
const NEVER = "first does nothing, 5h later does nothing";

const every = (everyMs: number, behavior: string) => ({
  accepted: true,
  effective: { everyMs },
  behavior,
});
const enabled = (on: boolean) => ({
  accepted: true,
  effective: { enabled: on },
  behavior: on ? ONCE : NEVER,
});

describe("observations", () => {
  confinedTest(
    "an omitted, two supplied and the documented value, through the reader and its consumer",
    async () => {
      const head = entry("every", "`4h`; how long after a review");
      expect(await observe(runner(), head)).toEqual({
        coverage: "complete",
        facts: {
          settings: [
            {
              setting: "review.every",
              reader: READ_BY,
              consumer: USED_BY,
              beside: { enabled: true },
              passes_on: ["everyMs"],
              runs: [
                { given: "omitted", ...every(21_600_000, ONCE) },
                {
                  given: "supplied",
                  value: "90m",
                  ...every(5_400_000, TWICE),
                },
                {
                  given: "supplied",
                  value: "7h",
                  ...every(25_200_000, ONCE),
                },
                {
                  given: "documented default",
                  value: "4h",
                  ...every(14_400_000, TWICE),
                },
              ],
            },
          ],
        },
      });
    },
    TIMEOUT,
  );

  confinedTest(
    "a setting that is dropped passes nothing on, and one with nothing beside it is also tried without its section",
    async () => {
      const head = {
        [REFERENCE]: reference({
          enabled: "`false`; whether one runs",
          cadence: "none; read and ignored",
        }),
      };
      const dropped = { accepted: true, effective: {}, behavior: null };
      expect(await observe(runner(), head)).toMatchObject({
        coverage: "complete",
        facts: {
          settings: [
            {
              setting: "review.enabled",
              passes_on: ["enabled"],
              runs: [
                { given: "no section", ...enabled(false) },
                { given: "omitted", ...enabled(false) },
                { given: "supplied", value: true, ...enabled(true) },
                {
                  given: "documented default",
                  value: false,
                  ...enabled(false),
                },
              ],
            },
            {
              setting: "review.cadence",
              consumer: "not probed",
              passes_on: [],
              runs: [
                { given: "no section", ...dropped },
                { given: "omitted", ...dropped },
                { given: "supplied", value: "90m", ...dropped },
                { given: "supplied", value: "7h", ...dropped },
              ],
            },
          ],
        },
      });
    },
    TIMEOUT,
  );

  confinedTest(
    "a refused value is recorded with the reader's words, and nothing is passed on for it",
    async () => {
      const observed = await observe(
        runner(),
        entry("cadence", "`often`; how often"),
      );
      expect(observed).toMatchObject({ coverage: "complete" });
      expect(JSON.stringify(observed)).toContain(
        JSON.stringify({
          given: "documented default",
          value: "often",
          accepted: false,
          refusal: "review.cadence must be a duration",
          effective: null,
          behavior: null,
        }),
      );
    },
    TIMEOUT,
  );

  confinedTest(
    "only the head is observed, the same way each time",
    async () => {
      const base = reads(READER_SOURCE.replace('"6h"', '"4h"'));
      const first = await observe(runner(), {}, base);
      expect(JSON.stringify(first)).toContain('"everyMs":21600000');
      expect(JSON.stringify(first)).not.toContain('"everyMs":14400000');
      expect(await observe(runner(), {}, base)).toEqual(first);
    },
    TIMEOUT,
  );
});

describe("gaps", () => {
  const broken: [what: string, head: Files, gap: string][] = [
    [
      "a reader that throws as it loads",
      reads('throw new Error("broken on purpose");\n'),
      "review.enabled, review.every, review.cadence: repo/src/lib/review-config.ts did not load: broken on purpose",
    ],
    [
      "a reader that throws when it is asked",
      reads('export function reviewSettings() { throw new Error("no"); }\n'),
      "reviewSettings threw: no",
    ],
    [
      "a reader that is not there yet",
      reads("export const other = 1;\n"),
      "repo/src/lib/review-config.ts exports no function reviewSettings",
    ],
    [
      "a key the reader does not know yet",
      reads(
        'export const reviewSettings = (section) => section && Object.keys(section).length > 0 ? { ok: false, failure: { reason: "review has an unknown key" } } : { ok: true, value: {} };\n',
      ),
      "every value supplied is refused: review has an unknown key",
    ],
  ];
  for (const [what, head, gap] of broken)
    confinedTest(
      `${what} leaves the settings unobserved`,
      async () => {
        const observed = await observe(runner(), head);
        expect(observed).toMatchObject({ coverage: "unavailable" });
        expect("gap" in observed && observed.gap).toContain(gap);
      },
      TIMEOUT,
    );

  confinedTest(
    "a consumer with an external dependency takes only its own settings",
    async () => {
      const head = {
        ...reads(`${READER_SOURCE}// more\n`),
        [CONSUMER]: `import { z } from "zod";\nz.string();\n${CONSUMER_SOURCE}`,
      };
      const observed = await observe(runner(), head);
      expect(observed).toMatchObject({
        coverage: "partial",
        facts: { settings: [{ setting: "review.cadence" }] },
      });
      const gap = "gap" in observed ? observed.gap : "";
      expect(gap).toStartWith("review.enabled, review.every: ");
      expect(gap).toContain('imports external package "zod"');
    },
    TIMEOUT,
  );

  test("a change that covers no setting is no case", async () => {
    const unused: CheckRunner = {
      identity: "unused",
      run: () => Promise.reject(new Defect("nothing is run")),
    };
    expect(await observe(unused, { "other.txt": "new\n" })).toEqual({
      coverage: "unavailable",
      gap: "the change edits no mapped setting's entry or reader, so this is no case of the procedure",
    });
  });
});

describe("the runner", () => {
  const answering = (
    answer: Awaited<ReturnType<CheckRunner["run"]>>,
  ): CheckRunner => ({ identity: "fake", run: async () => answer });
  const head = entry("cadence", "`1h`; how often");

  test.each<RunnerCode>(["not-confined", "cancelled", "digest-mismatch"])(
    "a host that answers %p makes no evidence at all",
    async (code) => {
      const by = answering(failed(code, "the host cannot"));
      await expect(observe(by, head)).rejects.toThrow(Defect);
    },
  );

  test.each<RunnerCode>(["timeout", "check-failed", "too-large"])(
    "a run that ends with %p is a gap with its reason",
    async (code) => {
      const by = answering(failed(code, "it did not end"));
      expect(await observe(by, head)).toEqual({
        coverage: "unavailable",
        gap: "review.cadence: it did not end",
      });
    },
  );

  const run = {
    accepted: true,
    refusal: null,
    effective: { a: 1 },
    behavior: null,
  };
  const answer = (runs: unknown): unknown => ({
    version: 1,
    settings: [{ name: "review.cadence", runs }],
  });
  const five = (one: unknown) => [run, run, run, run, one];
  const refused = (refusal: unknown) => ({ ...run, accepted: false, refusal });
  const odd: [what: string, printed: unknown][] = [
    ["no JSON", undefined],
    ["another version", { version: 2, settings: [] }],
    ["no answer for the setting", { version: 1, settings: [] }],
    [
      "an answer for another",
      { version: 1, settings: [{ name: "x", runs: five(run) }] },
    ],
    ["a run too few", answer([run, run, run, run])],
    ["a run that is no object", answer(five(null))],
    ["acceptance that is no flag", answer(five({ ...run, accepted: "yes" }))],
    ["a refusal without words", answer(five(refused(null)))],
    ["a blank refusal", answer(five(refused(" ")))],
    ["a refusal over 200 characters", answer(five(refused("x".repeat(201))))],
    ["a refusal with a control character", answer(five(refused("a\u001b[2J")))],
    ["behaviour nobody asked for", answer(five({ ...run, behavior: "x" }))],
    [
      "a problem that is no text",
      {
        version: 1,
        settings: [{ name: "review.cadence", problem: 1 }],
      },
    ],
  ];
  test.each(odd)("an answer with %s is a gap", async (_what, printed) => {
    const stdout = JSON.stringify(printed) ?? "no JSON";
    const by = answering(ok({ stdout, stderr: "", durationMs: 1 }));
    expect(await observe(by, head)).toEqual({
      coverage: "unavailable",
      gap: "review.cadence: the probe's answer is not of its form",
    });
  });

  const numbered = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, at) => [`f${at}`, at]),
    );
  test.each<[what: string, effective: object, coverage: string]>([
    ["eight fields that change", { a: 1, ...numbered(8) }, "complete"],
    ["nine fields that change", { a: 1, ...numbered(9) }, "unavailable"],
    ["a field of 200 characters", { a: "x".repeat(198) }, "complete"],
    ["a field of 201 characters", { a: "x".repeat(199) }, "unavailable"],
  ])(
    "the evidence has room for %s, or says that it has not",
    async (_what, effective, coverage) => {
      const stdout = JSON.stringify(answer(five({ ...run, effective })));
      const by = answering(ok({ stdout, stderr: "", durationMs: 1 }));
      const result = await observe(by, head);
      expect(result.coverage).toBe(coverage as typeof result.coverage);
      if (result.coverage === "unavailable")
        expect(result.gap).toBe(
          "review.cadence: its reader passes on more than the evidence has room for",
        );
    },
  );

  test("an answer of its form is taken", async () => {
    const stdout = JSON.stringify(answer(five(run)));
    const by = answering(ok({ stdout, stderr: "", durationMs: 1 }));
    expect(await observe(by, head)).toMatchObject({
      coverage: "complete",
      facts: { settings: [{ setting: "review.cadence", passes_on: [] }] },
    });
  });
});
