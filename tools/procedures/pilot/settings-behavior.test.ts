/** What the code of one revision does with a setting, observed in this host's own sandbox. */
import { describe, expect, test } from "bun:test";
import {
  Defect,
  failed,
  JigError,
  ok,
} from "../../../plugin/shared/outcome.ts";
import type { CheckRunner, RunnerCode } from "../contract.ts";
import type { History } from "../history.ts";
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

/** The fields the settings were seen to change, or the gap. */
const seen = (result: ReaderResult): unknown =>
  result.coverage === "complete"
    ? (
        result.facts as { settings: { setting: string; passes_on: string[] }[] }
      ).settings.map((one) => [one.setting, ...one.passes_on])
    : result.gap;

const ALL_SEEN = [
  ["review.enabled", "enabled"],
  ["review.every", "everyMs"],
  ["review.cadence"],
];

describe("each run has a process of its own", () => {
  /** The reader, with `answer` as what its export gives for a section. */
  const wrapped = (answer: string) =>
    READER_SOURCE.replace(
      "export function reviewSettings(",
      `export const reviewSettings = (section) => ${answer};\nfunction read(`,
    );
  const alone: [what: string, source: string][] = [
    [
      "a reader that keeps its first answer",
      `let kept;\n${wrapped("(kept ??= read(section))")}`,
    ],
    [
      "a reader that keeps its first answer in a file",
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const at = process.env.HOME + "/kept.json";
const keep = (answer) => {
  if (!existsSync(at)) writeFileSync(at, JSON.stringify(answer));
  return JSON.parse(readFileSync(at, "utf8"));
};
${wrapped("keep(read(section))")}`,
    ],
    [
      "a module that prints and leaves a timer running",
      `console.log("loaded");\nsetInterval(() => {}, 1_000);\n${READER_SOURCE}`,
    ],
    [
      "a module that replaces a global function",
      `${READER_SOURCE}JSON.stringify = () => "{}";\n`,
    ],
  ];
  for (const [what, source] of alone)
    confinedTest(
      `${what} changes nothing in another run`,
      async () => {
        expect(seen(await observe(runner(), reads(source)))).toEqual(ALL_SEEN);
      },
      TIMEOUT,
    );

  const FORGED = JSON.stringify({
    version: 1,
    settings: ["enabled", "every", "cadence"].map((name) => ({
      name: `review.${name}`,
      runs: [],
    })),
    run: { accepted: true, refusal: null, effective: {}, behavior: null },
  });
  confinedTest(
    "one that ends before it was asked gives no observation, whatever it printed",
    async () => {
      const source = `import { writeSync } from "node:fs";
writeSync(1, ${JSON.stringify(`${FORGED}\n`)});
console.error("error: stopped on purpose");
process.exit(0);
${READER_SOURCE}`;
      expect(seen(await observe(runner(), reads(source)))).toBe(
        "review.enabled, review.every, review.cadence: a run ended without an answer (status 0): error: stopped on purpose",
      );
    },
    TIMEOUT,
  );

  confinedTest(
    "a reader that passes on another value each time is not observed",
    async () => {
      const source = READER_SOURCE.replace(
        'owner: "host"',
        'owner: "host", readAt: performance.timeOrigin + performance.now()',
      );
      expect(seen(await observe(runner(), reads(source)))).toBe(
        "review.enabled, review.every, review.cadence: two runs with the setting left out differ",
      );
    },
    TIMEOUT,
  );
});

describe("what a run leaves behind", () => {
  /** Starts a process that outlives its run and holds both of its pipes. */
  const HOLDS = `Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] }).unref();\n`;
  const every = (source: string) =>
    observe(runner(), reads(source), {}, MAP.slice(1, 2));

  confinedTest(
    "a process that holds its pipes open delays nothing once it has answered",
    async () => {
      const started = performance.now();
      const result = await every(READER_SOURCE + HOLDS);
      expect(seen(result)).toEqual([["review.every", "everyMs"]]);
      expect(performance.now() - started).toBeLessThan(30_000);
    },
    TIMEOUT,
  );

  confinedTest(
    "nor when it ended without an answer, and what it wrote is kept",
    async () => {
      const started = performance.now();
      const source = `${HOLDS}console.error("error: stopped on purpose");\nprocess.exit(3);\n${READER_SOURCE}`;
      expect(seen(await every(source))).toBe(
        "review.every: a run ended without an answer (status 3): error: stopped on purpose",
      );
      expect(performance.now() - started).toBeLessThan(30_000);
    },
    TIMEOUT,
  );
});

describe("what the code of the past says", () => {
  confinedTest(
    "is left out when its line never ended",
    async () => {
      const source = `import { writeSync } from "node:fs";
Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] }).unref();
writeSync(2, "a-value-the-ho");
process.exit(3);
${READER_SOURCE}`;
      const result = await observe(runner(), reads(source));
      expect(seen(result)).toBe(
        "review.enabled, review.every, review.cadence: a run ended without an answer (status 3): a line too long or without an end",
      );
    },
    TIMEOUT,
  );

  const thrown = (text: string) =>
    reads(`throw new Error(${JSON.stringify(text)});\n`);
  const LOAD = "repo/src/lib/review-config.ts did not load: ";

  confinedTest(
    "is handed over as a whole line, since a cut could leave a part of a secret",
    async () => {
      const line = `${"x".repeat(150)} a-value-the-host-names`;
      expect(seen(await observe(runner(), thrown(`${line}\nmore`)))).toBe(
        `review.enabled, review.every, review.cadence: ${LOAD}${line}`,
      );
    },
    TIMEOUT,
  );

  confinedTest(
    "is left out when the line is longer than any is shown",
    async () => {
      const line = "a-value-the-host-names ".repeat(60);
      expect(seen(await observe(runner(), thrown(line)))).toBe(
        `review.enabled, review.every, review.cadence: ${LOAD}a line too long or without an end`,
      );
    },
    TIMEOUT,
  );

  confinedTest(
    "includes the names of its fields, which are not cut either",
    async () => {
      const field = `${"f".repeat(50)}-a-value-the-host-names`;
      const source = READER_SOURCE.replace(
        'owner: "host"',
        `${JSON.stringify(field)}: () => 1`,
      );
      expect(seen(await observe(runner(), reads(source)))).toBe(
        `review.enabled, review.every, review.cadence: reviewSettings passes on a value at ${field} that JSON cannot hold`,
      );
    },
    TIMEOUT,
  );
});

describe("what JSON cannot hold as it is", () => {
  const values = [
    'new Set(["on"])',
    'new Map([["ms", 1]])',
    "() => 1",
    "Number.POSITIVE_INFINITY",
    "new Date(0)",
    "10n",
    "[undefined]",
  ];
  for (const value of values)
    confinedTest(
      `${value} leaves the settings unobserved`,
      async () => {
        const source = READER_SOURCE.replace('"host"', value);
        expect(seen(await observe(runner(), reads(source)))).toBe(
          `review.enabled, review.every, review.cadence: reviewSettings passes on a value at ${value === "[undefined]" ? "owner.0" : "owner"} that JSON cannot hold`,
        );
      },
      TIMEOUT,
    );

  confinedTest(
    "a field that is undefined counts as one that is not there",
    async () => {
      const source = READER_SOURCE.replace('"host"', "undefined");
      expect(seen(await observe(runner(), reads(source)))).toEqual(ALL_SEEN);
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

  test("a reference that cannot be read again leaves no observation", async () => {
    const comparison = change({}, entry("cadence", "`1h`; how often"));
    const unused: CheckRunner = {
      identity: "unused",
      run: () => Promise.reject(new Defect("nothing is run")),
    };
    const result = await withHistory(comparison, (history) => {
      let reads = 0;
      const failing: History = {
        ...history,
        readFile: (revision, path, most) => {
          if (path === REFERENCE) reads += 1;
          // Once at each revision to see what is covered, then for the default.
          return reads > 2
            ? Promise.resolve(failed("unreadable", "the object is gone"))
            : history.readFile(revision, path, most);
        },
      };
      const reader = settingBehaviorReader(unused, MAP);
      return reader.read(failing, caseInput(comparison));
    });
    expect(result).toEqual({
      coverage: "unavailable",
      gap: "the object is gone",
    });
  });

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

  const withSignal = (
    by: CheckRunner,
    files: Files,
    signal: AbortSignal,
  ): Promise<ReaderResult> => {
    const comparison = change({}, files);
    const reader = settingBehaviorReader(by, MAP);
    return withHistory(comparison, (history) =>
      reader.read(history, caseInput(comparison), signal),
    );
  };

  test("a signal already aborted starts no probe", async () => {
    let calls = 0;
    const by: CheckRunner = {
      identity: "fake",
      run: async () => {
        calls += 1;
        return ok({ stdout: "", stderr: "", durationMs: 1 });
      },
    };
    const thrown = await withSignal(by, head, AbortSignal.abort()).catch(
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(Defect);
    expect(calls).toBe(0);
  });

  test("a signal passed to a probe ends the collection without another group", async () => {
    const controller = new AbortController();
    const run = {
      accepted: true,
      refusal: null,
      effective: { enabled: true },
      behavior: "a tick reviews",
    };
    const runs = Array.from({ length: 5 }, () => run);
    const stdout = JSON.stringify({
      version: 1,
      settings: [
        { name: "review.enabled", runs },
        { name: "review.every", runs },
      ],
    });
    const calls: { signal?: AbortSignal; timeoutMs: number }[] = [];
    const by: CheckRunner = {
      identity: "fake",
      run: async (launch) => {
        calls.push(launch);
        controller.abort();
        return ok({ stdout, stderr: "", durationMs: 1 });
      },
    };
    const thrown = await withSignal(
      by,
      { [READER]: `${READER_SOURCE}// more\n` },
      controller.signal,
    ).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(Defect);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal).toBe(controller.signal);
    expect(calls[0]?.timeoutMs).toBe(60_000);
  });

  test.each<RunnerCode>(["not-confined", "cancelled", "digest-mismatch"])(
    "a host that answers %p makes no evidence at all",
    async (code) => {
      const by = answering(failed(code, "the host cannot"));
      const thrown = await observe(by, head).catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(Defect);
      expect(thrown).toMatchObject({
        cause: { code, reason: "the host cannot" },
      });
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

  test("a run that fails says what it wrote, on one line", async () => {
    const said = "1 | const x;\n\nerror: out of luck\n    at x.ts:1\n";
    const cause = new JigError("check-diagnostics", said);
    const by = answering(failed("check-failed", "it exited with 1", cause));
    expect(await observe(by, head)).toEqual({
      coverage: "unavailable",
      gap: "review.cadence: it exited with 1; it wrote: error: out of luck",
    });
  });

  test("an answer that cannot be read says what was written beside it", async () => {
    const by = answering(
      ok({ stdout: "oops", stderr: "a warning\n", durationMs: 1 }),
    );
    expect(await observe(by, head)).toEqual({
      coverage: "unavailable",
      gap: "review.cadence: the probe's answer is not JSON; it wrote: a warning",
    });
  });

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
  /** The five runs of the setting, the last one `one`, and the repeated omission. */
  const five = (one: unknown) => [run, run, run, run, one, run];
  const refused = (refusal: unknown) => ({ ...run, accepted: false, refusal });
  const odd: [what: string, printed: unknown][] = [
    ["another version", { version: 2, settings: [] }],
    ["no answer for the setting", { version: 1, settings: [] }],
    [
      "an answer for another",
      { version: 1, settings: [{ name: "x", runs: five(run) }] },
    ],
    ["a run too few", answer([run, run, run, run, run])],
    ["a run that is no object", answer(five(null))],
    ["acceptance that is no flag", answer(five({ ...run, accepted: "yes" }))],
    ["a refusal without words", answer(five(refused(null)))],
    ["a blank refusal", answer(five(refused(" ")))],
    [
      "a refusal longer than the probe gives one",
      answer(five(refused("x".repeat(2_001)))),
    ],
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
    const stdout = JSON.stringify(printed);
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

  test("a repeated omission that differs is a gap", async () => {
    const runs = [...five(run).slice(0, 5), { ...run, effective: { a: 2 } }];
    const stdout = JSON.stringify(answer(runs));
    const by = answering(ok({ stdout, stderr: "", durationMs: 1 }));
    expect(seen(await observe(by, head))).toBe(
      "review.cadence: two runs with the setting left out differ",
    );
  });

  test("an answer of its form is taken", async () => {
    const stdout = JSON.stringify(answer(five(run)));
    const by = answering(ok({ stdout, stderr: "", durationMs: 1 }));
    expect(await observe(by, head)).toMatchObject({
      coverage: "complete",
      facts: { settings: [{ setting: "review.cadence", passes_on: [] }] },
    });
  });
});
