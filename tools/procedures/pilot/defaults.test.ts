/** The study's own check on documented defaults, run as a program over evidence files. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scratch } from "../test-repo.ts";

const CHECK = join(import.meta.dir, "study/defaults.ts");

interface Answer {
  status: string;
  findings: {
    id: string;
    kind: string;
    scope: string;
    cause: string;
    evidence: string[];
    claim: string;
    recommendation: string;
  }[];
}

/** Run the check over these two readers' facts. */
function checked(
  configuration_reference: unknown,
  setting_behavior: unknown,
): { answer: Answer; stderr: string } {
  const directory = scratch("defaults-check");
  const files = { configuration_reference, setting_behavior };
  const evidence = Object.fromEntries(
    Object.entries(files).map(([name, facts]) => {
      const path = join(directory, `${name}.json`);
      writeFileSync(path, JSON.stringify(facts) ?? "");
      return [name, path];
    }),
  );
  const request = { version: 1, case: "D", scope: "settings", evidence };
  const ran = Bun.spawnSync([process.execPath, CHECK], {
    cwd: directory,
    stdin: Buffer.from(JSON.stringify(request)),
  });
  const [stdout, stderr] = [ran.stdout.toString(), ran.stderr.toString()];
  expectSpawnExit({ exitCode: ran.exitCode, stdout, stderr }, 0);
  const answer = JSON.parse(stdout);
  expect(answer).toMatchObject({ version: 1, case: "D" });
  return { answer, stderr };
}

const literal = (value: unknown) => ({ kind: "literal", value });
const entry = (over: object = {}) => ({
  setting: "review.enabled",
  file: "docs/SETTINGS.md",
  text: "| `review.enabled` | `false`; whether a review runs |",
  default: literal(false),
  ignored: "not-stated",
  more: false,
  ...over,
});

interface Run {
  given: string;
  value?: unknown;
  accepted: boolean;
  refusal?: string;
  effective: object | null;
  behavior: string | null;
}
const run = (
  given: string,
  effective: object,
  behavior: string | null,
  rest: Partial<Run> = {},
): Run => ({ given, accepted: true, effective, behavior, ...rest });

const DOES = "a tick reviews";
const DOES_NOT = "a tick does nothing";
const flag = (on: boolean): [object, string] => [
  { enabled: on },
  on ? DOES : DOES_NOT,
];

/** What the code did with a flag that is off when left out, with `documented` as the reference's value. */
const behavior = (over: object = {}, documented: Run[] = []) => ({
  setting: "review.enabled",
  reader: "src/config.ts reviewSettings",
  consumer: "src/review.ts reviewed",
  beside: {},
  passes_on: ["enabled"],
  runs: [
    run("no section", ...flag(false)),
    run("omitted", ...flag(false)),
    run("supplied", ...flag(true), { value: true }),
    ...(documented.length === 0
      ? [run("documented default", ...flag(false), { value: false })]
      : documented),
  ],
  ...over,
});
const on = (given: string) => run(given, ...flag(true), { value: true });
const off = (given: string) => run(given, ...flag(false), { value: false });

/** What the code did with a setting it reads and drops. */
const dropped = (over: object = {}) => ({
  setting: "review.enabled",
  reader: "src/config.ts reviewSettings",
  consumer: "not probed",
  beside: {},
  passes_on: [],
  runs: [
    run("omitted", {}, null),
    run("supplied", {}, null, { value: "90m" }),
    run("supplied", {}, null, { value: "7h" }),
  ],
  ...over,
});

const causes = (reference: object, code: object): [string, string][] => {
  const { answer } = checked({ settings: [reference] }, { settings: [code] });
  expect(answer.status).toBe("complete");
  return answer.findings.map(({ kind, cause }) => [kind, cause]);
};

describe("the documented default", () => {
  test("that omission gives as well is no finding", () => {
    expect(causes(entry(), behavior())).toEqual([]);
  });

  test("that omission contradicts is one finding, with both values", () => {
    const reference = entry({ default: literal(true) });
    const code = behavior({
      runs: [
        run("omitted", ...flag(false)),
        off("supplied"),
        on("documented default"),
      ],
    });
    const { answer } = checked({ settings: [reference] }, { settings: [code] });
    expect(answer).toMatchObject({
      status: "complete",
      findings: [
        {
          kind: "default",
          scope: "review.enabled",
          cause: "stale-default",
          evidence: ["configuration_reference", "setting_behavior"],
        },
      ],
    });
    const [finding] = answer.findings;
    expect(finding?.claim).toBe(
      "docs/SETTINGS.md gives true as the default of review.enabled. With that value src/config.ts reviewSettings passes on enabled = true, and src/review.ts reviewed does this: a tick reviews. With the setting left out it passes on enabled = false, and src/review.ts reviewed does this: a tick does nothing.",
    );
    expect(finding?.recommendation).toStartWith("Start from the reference");
  });

  test("that is contradicted only when the whole section is missing is a finding too", () => {
    const code = behavior({
      runs: [
        run("no section", ...flag(true)),
        run("omitted", ...flag(false)),
        on("supplied"),
        off("documented default"),
      ],
    });
    expect(causes(entry(), code)).toEqual([["default", "stale-default"]]);
  });

  test("that the code passes on alike and a consumer acts on otherwise is a finding", () => {
    const same = { enabled: "set" };
    const code = behavior({
      runs: [
        run("omitted", same, DOES_NOT),
        run("supplied", { enabled: "other" }, DOES, { value: false }),
        run("documented default", same, DOES, { value: true }),
      ],
    });
    const { answer } = checked(
      { settings: [entry({ default: literal(true) })] },
      { settings: [code] },
    );
    expect(answer.findings).toMatchObject([{ cause: "stale-default" }]);
    expect(answer.findings[0]?.claim).toContain(DOES);
    expect(answer.findings[0]?.claim).toContain(DOES_NOT);
  });

  describe("that omission gives in another form", () => {
    const formed = (omitted: string, consumer = "src/review.ts reviewed") => {
      const did = (said: string) => (consumer === "not probed" ? null : said);
      return behavior({
        consumer,
        passes_on: ["enabled", "value"],
        runs: [
          run("no section", { value: null }, did(omitted)),
          run("omitted", { enabled: false }, did(DOES_NOT)),
          run("supplied", { enabled: true }, did(DOES), { value: true }),
          run("documented default", { enabled: false }, did(DOES_NOT), {
            value: false,
          }),
        ],
      });
    };
    test("is a question while the consumer does the same", () => {
      const question = [["question", "default-of-another-form"]];
      expect(causes(entry(), formed(DOES_NOT))).toEqual(question as never);
      expect(causes(entry(), formed("", "not probed"))).toEqual(
        question as never,
      );
    });

    test("is a contradiction once the consumer does something else", () => {
      expect(causes(entry(), formed(DOES))).toEqual([
        ["default", "stale-default"],
      ]);
    });

    test("is a question too for an entry that says there is none", () => {
      const reference = entry({ default: { kind: "none" } });
      expect(causes(reference, formed(DOES_NOT))).toEqual([
        ["question", "none-or-off"],
      ]);
    });
  });

  test.each<{ value: unknown }>([
    { value: false },
    { value: 0 },
    { value: "" },
    { value: [] },
    { value: {} },
  ])(
    "that the entry says there is none of, while omission gives %p, is a question",
    ({ value }) => {
      const code = behavior({
        runs: [
          run("omitted", { enabled: value }, DOES_NOT),
          on("supplied"),
          run("supplied", { enabled: 2 }, DOES, { value: 2 }),
        ],
      });
      expect(causes(entry({ default: { kind: "none" } }), code)).toEqual([
        ["question", "none-or-off"],
      ]);
    },
  );

  test("that the entry says there is none of, while omission gives one, is a question", () => {
    const code = behavior({
      runs: [
        run("omitted", { every: 6 }, DOES),
        run("supplied", { every: 1 }, DOES, { value: 1 }),
        run("supplied", { every: 2 }, DOES_NOT, { value: 2 }),
      ],
    });
    const none = { default: { kind: "none" } };
    expect(causes(entry(none), code)).toEqual([
      ["question", "none-though-valued"],
    ]);
  });

  test.each([DOES, DOES_NOT])(
    "that omission passes on as null, where the consumer does: %s",
    (behaves) => {
      const code = behavior({
        runs: [
          run("omitted", { every: null }, behaves),
          run("supplied", { every: 1 }, DOES, { value: 1 }),
          run("supplied", { every: 2 }, DOES_NOT, { value: 2 }),
          run("documented default", { every: 6 }, DOES, { value: 6 }),
        ],
      });
      expect(causes(entry({ default: literal(6) }), code)).toEqual([
        behaves === DOES
          ? ["question", "default-of-another-form"]
          : ["default", "stale-default"],
      ]);
    },
  );

  test("that is ambiguous is a question, never a contradiction", () => {
    const why = "its first clause is not one plain value";
    const reference = entry({ default: { kind: "ambiguous", why } });
    const { answer } = checked(
      { settings: [reference] },
      { settings: [behavior({}, [off("supplied")])] },
    );
    expect(answer.findings).toMatchObject([
      { kind: "question", cause: "ambiguous-default" },
    ]);
    expect(answer.findings[0]?.claim).toContain(why);
    expect(answer.findings[0]?.recommendation).toContain("?");
  });

  test("that the code refuses as a value is a question", () => {
    const reference = entry({ default: literal("off") });
    const refused: Run = {
      given: "documented default",
      value: "off",
      accepted: false,
      refusal: "must be true or false",
      effective: null,
      behavior: null,
    };
    const code = behavior({}, [off("supplied"), refused]);
    expect(causes(reference, code)).toEqual([["question", "refused-default"]]);
  });
});

describe("an option that is accepted", () => {
  const none = { default: { kind: "none" } };

  test("and dropped, which the entry says, is no finding", () => {
    expect(causes(entry({ ...none, ignored: "stated" }), dropped())).toEqual(
      [],
    );
  });

  test("and dropped, which the entry does not say, is a question", () => {
    const { answer } = checked(
      { settings: [entry(none)] },
      { settings: [dropped()] },
    );
    expect(answer.findings).toMatchObject([
      { kind: "question", cause: "unsaid-ignored-option" },
    ]);
    expect(answer.findings[0]?.claim).toBe(
      'src/config.ts reviewSettings accepts "90m" and "7h" for review.enabled and passes on the same settings as without it. Its entry in docs/SETTINGS.md does not plainly say that it is ignored.',
    );
  });

  test("and dropped, which the entry says in a cell that settles no default, is no finding", () => {
    const why = "its first clause is not one plain value";
    const reference = entry({
      default: { kind: "ambiguous", why },
      ignored: "stated",
    });
    expect(causes(reference, dropped())).toEqual([]);
  });

  test("and has an effect, where the wording may say it is ignored, is a question", () => {
    expect(causes(entry({ ignored: "unclear" }), behavior())).toEqual([
      ["question", "unclear-effective-option"],
    ]);
  });

  test("and dropped, where the wording may say so, is a question", () => {
    const reference = entry({ ...none, ignored: "unclear" });
    expect(causes(reference, dropped())).toEqual([
      ["question", "unclear-ignored-option"],
    ]);
  });

  test("and passed on to a consumer that does the same each time is a question, since another may use it", () => {
    const same = (one: Run): Run => ({ ...one, behavior: DOES_NOT });
    const code = behavior({ runs: behavior().runs.map(same) });
    const { answer } = checked({ settings: [entry()] }, { settings: [code] });
    expect(answer.findings).toMatchObject([
      { kind: "question", cause: "no-effect-seen" },
    ]);
    expect(answer.findings[0]?.claim).toContain(
      "passes it on as enabled, and src/review.ts reviewed did the same each time",
    );
    expect(causes(entry({ ignored: "stated" }), code)).toEqual([]);
  });

  test("and has an effect, though the entry says it is ignored, is one", () => {
    expect(causes(entry({ ignored: "stated" }), behavior())).toEqual([
      ["ignored-option", "effective-option-described-as-ignored"],
    ]);
  });

  test("and is ignored, while its default is stale, keeps the default finding", () => {
    const code = behavior({
      runs: [
        run("omitted", { enabled: false }, DOES_NOT),
        run("supplied", { enabled: true }, DOES_NOT, { value: true }),
        run("documented default", { enabled: true }, DOES_NOT, {
          value: true,
        }),
      ],
    });
    expect(
      causes(entry({ default: literal(true), ignored: "stated" }), code),
    ).toEqual([["default", "stale-default"]]);
  });

  test("and is ignored, where only the missing section changes the consumer, is no ignored option", () => {
    const code = behavior({
      runs: [
        run("no section", { enabled: false }, DOES),
        run("omitted", { enabled: false }, DOES_NOT),
        run("supplied", { enabled: true }, DOES_NOT, { value: true }),
        run("documented default", { enabled: false }, DOES_NOT, {
          value: false,
        }),
      ],
    });
    expect(causes(entry({ ignored: "stated" }), code)).toEqual([
      ["default", "stale-default"],
    ]);
  });

  test("and has an effect, though the entry says it is ignored beside words that may limit that, is a question", () => {
    const reference = entry({ ignored: "stated", more: true });
    expect(causes(reference, behavior())).toEqual([
      ["question", "unclear-effective-option"],
    ]);
  });

  test("and passed on with no consumer probed is never said to take effect", () => {
    const unprobed = (one: Run): Run => ({ ...one, behavior: null });
    const code = behavior({
      consumer: "not probed",
      runs: behavior().runs.map(unprobed),
    });
    expect(causes(entry(), code)).toEqual([]);
    const { answer } = checked(
      { settings: [entry({ ignored: "stated" })] },
      { settings: [code] },
    );
    expect(answer.findings).toMatchObject([
      { kind: "question", cause: "passed-on-option-described-as-ignored" },
    ]);
    expect(answer.findings[0]?.claim).toContain(
      "Nothing here shows whether it has an effect",
    );
  });
});

test("a claim stays within what a report may hold, with both sides in it", () => {
  const wide = (letter: string) =>
    Object.fromEntries(
      Array.from({ length: 8 }, (_, at) => [`field${at}`, letter.repeat(190)]),
    );
  const code = behavior({
    consumer: "not probed",
    passes_on: Object.keys(wide("a")),
    runs: [
      run("omitted", wide("a"), null),
      run("supplied", wide("b"), null, { value: 1 }),
      run("documented default", wide("c"), null, { value: "v".repeat(400) }),
    ],
  });
  const reference = entry({ default: literal("v".repeat(400)) });
  const { answer } = checked({ settings: [reference] }, { settings: [code] });
  const claim = answer.findings[0]?.claim ?? "";
  expect(claim.length).toBeLessThan(2_000);
  expect(claim).toContain("ccc");
  expect(claim).toContain("With the setting left out");
  expect(claim).toContain("aaa");
});

test("a file that is no JSON is told by its fault's class, and none of its text", () => {
  const directory = scratch("defaults-check");
  const path = join(directory, "facts.json");
  writeFileSync(path, "private_word");
  const evidence = { configuration_reference: path, setting_behavior: path };
  const ran = Bun.spawnSync([process.execPath, CHECK], {
    cwd: directory,
    stdin: Buffer.from(JSON.stringify({ version: 1, case: "D", evidence })),
  });
  const [stdout, stderr] = [ran.stdout.toString(), ran.stderr.toString()];
  expectSpawnExit({ exitCode: ran.exitCode, stdout, stderr }, 0);
  expect(stderr).toBe(
    "configuration_reference is no JSON file (SyntaxError)\n",
  );
});

test("evidence that cannot be read ends the check as a fault, not as a case that lacks something", () => {
  const directory = scratch("defaults-check");
  const evidence = {
    configuration_reference: join(directory, "nowhere.json"),
    setting_behavior: join(directory, "nowhere.json"),
  };
  const ran = Bun.spawnSync([process.execPath, CHECK], {
    cwd: directory,
    stdin: Buffer.from(JSON.stringify({ version: 1, case: "D", evidence })),
  });
  const [stdout, stderr] = [ran.stdout.toString(), ran.stderr.toString()];
  expectSpawnExit({ exitCode: ran.exitCode, stdout, stderr }, 1);
  expect(stdout).toBe("");
  expect(stderr).toContain("ENOENT");
});

test("each finding has its own identifier, in the order of the settings", () => {
  const stale = { default: literal(true), ignored: "stated" };
  const runs = [
    run("omitted", ...flag(false)),
    off("supplied"),
    on("documented default"),
  ];
  const { answer } = checked(
    { settings: [entry(stale), entry({ setting: "review.other" })] },
    {
      settings: [behavior({ runs }), behavior({ setting: "review.other" })],
    },
  );
  expect(answer.findings.map(({ id, cause }) => [id, cause])).toEqual([
    ["D1", "stale-default"],
    ["D2", "effective-option-described-as-ignored"],
  ]);
});

describe("evidence that cannot be compared is incomplete, never clean", () => {
  const sound = { settings: [entry()] };
  const code = { settings: [behavior()] };
  const refusedRuns = [
    run("omitted", {}, null),
    run("supplied", {}, null, { value: "90m" }),
  ];
  const cases: [what: string, reference: unknown, behaviour: unknown][] = [
    [
      "an entry that is missing",
      { settings: [entry({ text: null, default: { kind: "missing" } })] },
      code,
    ],
    ["facts that are no object", [], code],
    ["no setting at all", { settings: [] }, { settings: [] }],
    ["a file that is no JSON", undefined, code],
    ["settings the code was not asked about", sound, { settings: [] }],
    [
      "observations of another setting",
      sound,
      { settings: [behavior({ setting: "review.other" })] },
    ],
    [
      "a default of an unknown kind",
      { settings: [entry({ default: { kind: "guess" } })] },
      code,
    ],
    [
      "an unknown word on being ignored",
      { settings: [entry({ ignored: "maybe" })] },
      code,
    ],
    [
      "a documented value nobody ran",
      { settings: [entry({ default: literal(true) })] },
      code,
    ],
    ["runs that are no list", sound, { settings: [behavior({ runs: {} })] }],
    [
      "a run of an unknown kind",
      sound,
      { settings: [behavior({ runs: [run("guessed", {}, null)] })] },
    ],
    [
      "a run that is neither accepted nor refused",
      sound,
      {
        settings: [
          behavior({}, [
            { ...off("documented default"), accepted: "yes" } as never,
          ]),
        ],
      },
    ],
    [
      "a consumer without its behaviour",
      sound,
      {
        settings: [
          behavior({
            runs: behavior().runs.map((one) => ({ ...one, behavior: null })),
          }),
        ],
      },
    ],
    [
      "no run with the setting left out",
      sound,
      { settings: [behavior({ runs: behavior().runs.slice(2) })] },
    ],
    [
      "one accepted value alone, which may be the default",
      { settings: [entry({ default: { kind: "none" } })] },
      { settings: [dropped({ runs: refusedRuns })] },
    ],
  ];
  test.each(cases)("%s", (_what, reference, behaviour) => {
    const { answer, stderr } = checked(reference, behaviour);
    expect(answer).toEqual({
      version: 1,
      case: "D",
      status: "incomplete",
      findings: [],
    } as never);
    expect(stderr.trim()).not.toBe("");
  });
});
