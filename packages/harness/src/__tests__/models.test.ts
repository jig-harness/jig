// Scope: the model profiles: which files the loader refuses, how an
// installation's file lies over the shipped one, and what a person is shown.
import { describe as group, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findProfile,
  type Profile,
  type Profiles,
  readProfiles,
  tierOf,
} from "../models/catalog.ts";
import { describe, driftOf, overview, runModels } from "../models/command.ts";

const TODAY = "2026-12-21";

const SHIPPED = `
version: 1
models:
  gpt-6.2-sol:
    name: GPT-6.2 Sol
    maker: OpenAI
    family: { runtime: codex, alias: sol }
    sources:
      page: { url: "https://example.com/sol", read_on: "2026-12-20" }
      early: { url: "https://example.com/early", read_on: 2026-11-20 }
    context_tokens: { value: 1000, from: page }
    strength: { value: Everyday work, from: early }
    scores:
      - { name: Bench, version: "2", value: 54, unit: points, effort: max, from: page }
    suppliers:
      openai:
        ids: [gpt-6.2-sol]
        harnesses: [codex]
        price: { value: { currency: USD, input: 2, output: 10 }, from: page }
        plan: { value: In the plans, from: page }
`;

const read = (shipped: string, own?: string) =>
  readProfiles(
    { text: shipped, path: "shipped" },
    own === undefined ? undefined : { text: own, path: "own" },
  );

function profilesOf(shipped: string, own?: string): Profiles {
  const profiles = read(shipped, own);
  if (!profiles.ok) throw new Error(profiles.failure.reason);
  return profiles.value;
}

/** The one profile of the fixture. */
function solOf(shipped: string, own?: string): Profile {
  const profile = profilesOf(shipped, own)["gpt-6.2-sol"];
  if (!profile) throw new Error("the fixture has no such profile");
  return profile;
}

function reasonOf(shipped: string, own?: string): string {
  const profiles = read(shipped, own);
  return profiles.ok ? "accepted" : profiles.failure.reason;
}

const ownFile = (body: string) =>
  `version: 1\nmodels:\n  gpt-6.2-sol:\n${body}`;

group("what is refused", () => {
  test.each([
    [
      "an unknown field",
      "maker: OpenAI",
      "maker: OpenAI\n    colour: red",
      "models.gpt-6.2-sol.colour: expected no such field",
    ],
    [
      "a source nobody stated",
      "value: 1000, from: page",
      "value: 1000, from: memory",
      "models.gpt-6.2-sol.context_tokens.from: expected the name of one of the model's sources",
    ],
    [
      "a fact without a source",
      "value: 1000, from: page",
      "value: 1000",
      "models.gpt-6.2-sol.context_tokens.from: expected a value",
    ],
    [
      "a source without a day",
      ', read_on: "2026-12-20"',
      "",
      "models.gpt-6.2-sol.sources.page.read_on: expected a value",
    ],
    [
      "a day that does not exist",
      '"2026-12-20"',
      '"2026-02-30"',
      "sources.page.read_on: expected a day",
    ],
    [
      "an address that is not https",
      "https://example.com/sol",
      "http://example.com/sol",
      "sources.page.url: expected an https address",
    ],
    [
      "a price below zero",
      "input: 2",
      "input: -2",
      "suppliers.openai.price.value.input: expected a number that is not negative",
    ],
    [
      "a harness Jig does not run",
      "harnesses: [codex]",
      "harnesses: [cursor]",
      "suppliers.openai.harnesses[0]: expected one of claude",
    ],
    [
      "a family the list does not have",
      "alias: sol",
      "alias: luno",
      "family: expected a family in plugin/shared/model-families.ts",
    ],
    [
      "another version",
      "version: 1",
      "version: 2",
      "shipped: version: expected 1",
    ],
  ])("%s", (_, from, to, reason) => {
    const changed = SHIPPED.replace(from, to);
    expect(changed).not.toBe(SHIPPED);
    expect(reasonOf(changed)).toContain("shipped: ");
    expect(reasonOf(changed)).toContain(reason);
  });

  test.each([
    ["version: 1\nmodels: 2026-12-21", "models"],
    [ownFile("    sources: null"), "models.gpt-6.2-sol.sources"],
    [
      ownFile("    suppliers:\n      openai: 2026-12-21"),
      "models.gpt-6.2-sol.suppliers.openai",
    ],
  ])("rejects a scalar where a mapping is required (%s)", (own, at) => {
    expect(reasonOf(SHIPPED, own)).toContain(`own: ${at}: expected a mapping`);
  });

  test("a measurement in the shipped file", () => {
    const measured =
      "    measured:\n      - { stage: pickup, runs: 3, from: 2026-12-01, to: 2026-12-02, minutes: 4 }\n";
    expect(reasonOf(SHIPPED + measured)).toContain(
      "models.gpt-6.2-sol.measured",
    );
    expect(reasonOf(SHIPPED, ownFile(measured))).toBe("accepted");
  });

  test("an identifier two models claim", () => {
    const other = `version: 1
models:
  other:
    name: Other
    maker: Someone
    suppliers:
      someone: { ids: [gpt-6.2-sol], harnesses: [opencode] }
`;
    expect(reasonOf(SHIPPED, other)).toContain(
      "own: models.other.suppliers.someone.ids: expected an identifier other than gpt-6.2-sol",
    );
  });

  test("an identifier that is another model's key", () => {
    const other = `version: 1
models:
  other:
    name: Other
    maker: Someone
    suppliers:
      someone: { ids: [sol], harnesses: [opencode] }
`;
    const shipped = SHIPPED.replace("  gpt-6.2-sol:\n", "  sol:\n");
    expect(reasonOf(shipped, other)).toContain(
      "expected an identifier other than sol, which models.sol has",
    );
  });

  test("a new model that says too little, by the file that adds it", () => {
    expect(
      reasonOf(SHIPPED, "version: 1\nmodels:\n  other: { maker: Someone }"),
    ).toContain("own: models.other");
  });
});

group("an installation's file", () => {
  const own = ownFile(`    sources:
      contract: { url: "https://example.com/contract", read_on: 2026-12-21 }
    suppliers:
      openai:
        price: { value: { currency: EUR, input: 1, output: 5 }, from: contract }
`);

  test("replaces one field and leaves the others with their layer and source", () => {
    const { facts, suppliers } = solOf(SHIPPED, own);
    expect(suppliers.openai?.facts.price).toEqual({
      value: { currency: "EUR", input: 1, output: 5 },
      source: { url: "https://example.com/contract", readOn: "2026-12-21" },
      layer: "installation",
    });
    expect(suppliers.openai?.facts.plan?.layer).toBe("jig");
    expect(suppliers.openai?.ids).toEqual(["gpt-6.2-sol"]);
    expect(facts.context_tokens).toEqual({
      value: 1000,
      source: { url: "https://example.com/sol", readOn: "2026-12-20" },
      layer: "jig",
    });
  });

  test("is named where it sets an identifier, which has no source", () => {
    const profile = solOf(
      SHIPPED,
      ownFile("    suppliers:\n      openai: { ids: [gpt-6.2-sol, ours] }\n"),
    );
    expect(profile.installed).toEqual(["suppliers.openai.ids"]);
    expect(describe("gpt-6.2-sol", profile, TODAY)).toContain(
      "set by the installation: suppliers.openai.ids",
    );
    expect(solOf(SHIPPED).installed).toEqual([]);
  });

  test("is marked in the overview on the price it replaces", () => {
    expect(overview(profilesOf(SHIPPED, own), TODAY)).toContain(
      "openai EUR 1/5 (installation)",
    );
    expect(overview(profilesOf(SHIPPED), "2027-01-20")).toContain(
      "openai USD 2/10 (OLD)",
    );
  });

  test("cannot lean on a source the shipped file states", () => {
    expect(
      reasonOf(
        SHIPPED,
        ownFile("    context_tokens: { value: 5, from: page }\n"),
      ),
    ).toContain("own: models.gpt-6.2-sol.context_tokens.from");
  });
});

group("what a person is shown", () => {
  test("measurements before claims, few runs as preliminary, old facts as old", () => {
    const measured = ownFile(
      "    measured:\n      - { stage: pickup, effort: low, runs: 29, from: 2026-12-01, to: 2026-12-20, first_go: 0.9 }\n      - { stage: repair, runs: 30, from: 2026-12-01, to: 2026-12-20, minutes: 4 }\n",
    );
    const text = describe("gpt-6.2-sol", solOf(SHIPPED, measured), TODAY);
    expect(text.indexOf("Measured here")).toBeLessThan(text.indexOf("Claimed"));
    expect(text).toContain(
      "pickup at low: published at the first attempt 0.9\n    [29 runs, 2026-12-01 to 2026-12-20, PRELIMINARY]",
    );
    expect(text).toContain("[30 runs, 2026-12-01 to 2026-12-20]");
    expect(text).toContain(
      "strength: Everyday work\n    [jig, read 2026-11-20, OLD]",
    );
    expect(text).toContain("context tokens: 1000\n    [jig, read 2026-12-20]");
    expect(text).toContain("Bench 2: 54 points at max");
  });

  test("a fact turns old after 30 days, not on the thirtieth", () => {
    const profiles = profilesOf(SHIPPED);
    expect(overview(profiles, "2026-12-20")).not.toContain("OLD");
    expect(overview(profiles, "2026-12-21")).toContain("OLD facts: 1");
  });

  test("the tier of the family, and the model the families list names instead", () => {
    const profile = solOf(SHIPPED);
    expect(tierOf(profile)).toBe("strategic");
    expect(driftOf(profile)).toBeUndefined();
    const newer = solOf(
      SHIPPED.replace("ids: [gpt-6.2-sol]", "ids: [gpt-9-sol]"),
    );
    expect(driftOf(newer)?.model).toBe("gpt-6.2-sol");
  });
});

test("the shipped profiles are accepted and found by a supplier's identifier", () => {
  const profiles = profilesOf(
    readFileSync(join(import.meta.dir, "../models/catalog.yaml"), "utf8"),
  );
  expect(findProfile(profiles, "gemini-4-neon-high")?.[0]).toBe(
    "gemini-4-neon",
  );
  expect(findProfile(profiles, "melious/glm-5.3")?.[0]).toBe("glm-5.3");
  expect(findProfile(profiles, "no-such-model")).toBeUndefined();
});

group("jig models", () => {
  /** What the command answers in a Jig home that has `own` as its file. */
  function answer(args: readonly string[], own?: string) {
    const home = mkdtempSync(join(tmpdir(), "jig-models-"));
    const out = spyOn(console, "log").mockReturnValue(undefined);
    const err = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      if (own !== undefined) writeFileSync(join(home, "models.yaml"), own);
      const code = runModels(args, home);
      return {
        code,
        out: out.mock.calls.flat().join("\n"),
        err: err.mock.calls.flat().join(""),
      };
    } finally {
      out.mockRestore();
      err.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  }

  test("lists the shipped models where the installation has no file", () => {
    const { code, out } = answer([]);
    expect(code).toBe(0);
    expect(out).toContain("claude-opus-5-5: strategic; default effort medium");
  });

  test("says in JSON which facts are old and what the families list names", () => {
    const old = ownFile(
      '    sources:\n      ours: { url: "https://example.com/ours", read_on: 2020-01-01 }\n    context_tokens: { value: 5, from: ours }\n    suppliers:\n      openai: { ids: [gpt-9-sol] }\n',
    );
    const { models } = JSON.parse(answer(["gpt-9-sol", "--json"], old).out);
    expect(models["gpt-6.2-sol"].oldFacts).toContain("context_tokens");
    expect(models["gpt-6.2-sol"].familiesListNames).toBe("gpt-6.2-sol");
  });

  test("answers --help with its usage", () => {
    expect(answer(["--help"])).toMatchObject({
      code: 0,
      out: "usage: jig models [<model>] [--json]",
    });
  });

  test("prints one model as JSON with the installation's value and layer", () => {
    const { code, out } = answer(
      ["gpt-6.2-sol", "--json"],
      ownFile(
        '    sources:\n      ours: { url: "https://example.com/ours", read_on: 2026-12-21 }\n    context_tokens: { value: 5, from: ours }\n',
      ),
    );
    expect(code).toBe(0);
    const { models } = JSON.parse(out);
    expect(Object.keys(models)).toEqual(["gpt-6.2-sol"]);
    expect(models["gpt-6.2-sol"].tier).toBe("strategic");
    expect(models["gpt-6.2-sol"].facts.context_tokens).toMatchObject({
      value: 5,
      layer: "installation",
    });
  });

  test.each([
    [
      "a model nobody described",
      ["no-such-model"],
      undefined,
      "no profile for no-such-model",
    ],
    [
      "an option it does not have",
      ["--colour"],
      undefined,
      "usage: jig models",
    ],
    [
      "an installation's file it cannot read as profiles",
      [],
      "version: 3",
      "models.yaml: models: expected a value",
    ],
  ] as const)("refuses %s", (_, args, own, reason) => {
    const { code, out, err } = answer(args, own);
    expect(code).not.toBe(0);
    expect(out).toBe("");
    expect(err).toContain(reason);
  });
});
