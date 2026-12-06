import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  lintTaxonomyFile,
  lintTaxonomyText,
  type Taxonomy,
} from "../scripts/lib/taxonomy.ts";
import { validateLabels } from "../scripts/lib/validate.ts";
import {
  type Deps,
  main,
  placementMayChangeInvalidity,
} from "../scripts/validate-labels.ts";

const script = join(import.meta.dir, "..", "scripts", "validate-labels.ts");
const fixture = join(
  import.meta.dir,
  "fixtures",
  "validator",
  "label-taxonomy.yaml",
);
const taxonomy = lintTaxonomyFile(fixture).taxonomy as Taxonomy;
const base = ["feature", "small", "app", "area:api"];
const check = (...labels: string[]) => validateLabels(labels, taxonomy);
const errors = (...labels: string[]) => check(...labels).errors.join("\n");

test("the fixture taxonomy passes its own lint", () => {
  expect(lintTaxonomyFile(fixture).problems).toEqual([]);
});

describe("a complete label set", () => {
  test("is valid with no warning", () => {
    const result = check(...base, "agent:backend", "domain:billing");
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.valid).toBe(true);
  });

  test("sorts each label into its family", () => {
    expect(
      check(...base, "agent:backend", "has-migration", "routine").parsed,
    ).toEqual({
      types: ["feature"],
      groups: { size: ["small"], repo: ["app"], urgency: ["routine"] },
      categories: { area: ["area:api"], agent: ["agent:backend"] },
      flags: ["has-migration"],
      unknown: [],
    });
  });

  test("a repeated label counts once", () => {
    expect(check(...base, "small", "area:api").valid).toBe(true);
  });
});

describe("single-select groups and types", () => {
  test("two labels of one group are rejected (two repository labels)", () => {
    expect(errors(...base, "website")).toContain(
      "more than one label of group 'repo': app, website",
    );
  });

  test("two sizes are rejected", () => {
    expect(errors(...base, "large")).toContain(
      "more than one label of group 'size'",
    );
  });

  test("a required group with no label is rejected", () => {
    const result = check("feature", "small", "area:api");
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toContain(
      "no label of required group 'repo' (one of: app, website, tooling)",
    );
  });

  test("an optional group may be absent, but not doubled", () => {
    expect(check(...base).valid).toBe(true);
    expect(errors(...base, "routine", "pressing")).toContain("group 'urgency'");
  });

  test("no type is rejected", () => {
    expect(errors("small", "app", "area:api")).toContain(
      "no type label (one of: feature, bug, chore, docs)",
    );
  });

  test("two types are rejected", () => {
    expect(errors(...base, "bug")).toContain(
      "more than one type label: feature, bug",
    );
  });
});

describe("unknown labels", () => {
  test("a label the taxonomy does not define is rejected", () => {
    const result = check(...base, "platform", "agent:astronaut");
    expect(result.valid).toBe(false);
    expect(result.parsed.unknown).toEqual(["platform", "agent:astronaut"]);
    expect(result.errors.join("\n")).toContain(
      "unknown labels: platform, agent:astronaut",
    );
  });

  test("a status is not a label", () => {
    expect(errors(...base, "in-progress")).toContain("unknown label");
  });
});

describe("label names are checked as written", () => {
  test("whitespace around a name is rejected, not trimmed", () => {
    const result = check(...base, " area:api ");
    expect(result.valid).toBe(false);
    expect(result.errors.join("\n")).toContain(
      "whitespace around ' area:api ' (write the exact name: 'area:api')",
    );
    expect(result.labels).not.toContain(" area:api ");
  });

  test("an empty label is rejected, not dropped", () => {
    expect(errors(...base, "")).toContain("an empty label");
  });
});

describe("family ids that are Object.prototype names", () => {
  const prototypeNamed = lintTaxonomyText(`version: 1
types: [{id: bug}]
statuses: [{id: todo}]
groups:
  - id: __proto__
    required: true
    labels: [{id: small}]
  - id: constructor
    labels: [{id: app}]
categories:
  - id: toString
    prefix: "area:"
    labels: [{id: api}]
`);

  test("still lint, and are validated like any other id", () => {
    expect(prototypeNamed.problems).toEqual([]);
    const tax = prototypeNamed.taxonomy as Taxonomy;
    expect(validateLabels(["bug"], tax).errors).toContain(
      "no label of required group '__proto__' (one of: small)",
    );
    const full = validateLabels(["bug", "small", "app", "area:api"], tax);
    expect(full.errors).toEqual([]);
    expect(Object.entries(full.parsed.groups)).toEqual([
      ["__proto__", ["small"]],
      ["constructor", ["app"]],
    ]);
    expect(Object.hasOwn(full.parsed.categories, "toString")).toBe(true);
  });
});

describe("open categories", () => {
  test("any slug matching the pattern is accepted, the seeded one included", () => {
    for (const label of ["pattern:missing-await", "pattern:off-by-one"])
      expect(check("bug", "small", "app", "area:api", label).valid).toBe(true);
  });

  test("a slug that does not match the pattern is rejected", () => {
    for (const label of ["pattern:Off_By_One", "pattern:"])
      expect(errors("bug", "small", "app", "area:api", label)).toContain(
        "is not a valid 'pattern:' label: its slug must match",
      );
  });

  test("an unanchored pattern still matches the whole slug", () => {
    const unanchored = lintTaxonomyText(
      'types:\n  - id: bug\nstatuses:\n  - id: todo\ncategories:\n  - id: pattern\n    prefix: "pattern:"\n    open: "[a-z]+"\n',
    ).taxonomy as Taxonomy;
    expect(validateLabels(["bug", "pattern:flaky"], unanchored).valid).toBe(
      true,
    );
    for (const label of ["pattern:Foo bar", "pattern:flaky2"])
      expect(validateLabels(["bug", label], unanchored).errors).toEqual([
        `'${label}' is not a valid 'pattern:' label: its slug must match ^(?:[a-z]+)$`,
      ]);
  });

  test("its requires still applies: a pattern label needs the bug type", () => {
    expect(errors(...base, "pattern:off-by-one")).toContain(
      "pattern:off-by-one requires 'bug' beside it (category 'pattern')",
    );
  });
});

describe("a facet without its umbrella", () => {
  test("a stage facet without its domain label is rejected", () => {
    expect(errors(...base, "stage:planning")).toContain(
      "stage:planning requires 'domain:delivery' beside it",
    );
  });

  test("a stage facet beside its domain label is valid, one or several", () => {
    expect(check(...base, "domain:delivery", "stage:planning").valid).toBe(
      true,
    );
    expect(
      check(...base, "domain:delivery", "stage:planning", "stage:review").valid,
    ).toBe(true);
  });

  test("the umbrella alone is a complete labelling", () => {
    expect(check(...base, "domain:delivery").valid).toBe(true);
  });

  test("an unknown stage is rejected", () => {
    expect(errors(...base, "domain:delivery", "stage:bogus")).toContain(
      "unknown label: stage:bogus",
    );
  });

  test("a stakeholder facet without the hitl flag is rejected", () => {
    expect(errors(...base, "hitl:legal")).toContain(
      "hitl:legal requires 'hitl' beside it",
    );
  });

  test("the hitl flag without any stakeholder facet is rejected", () => {
    expect(errors(...base, "hitl")).toContain(
      "'hitl' requires at least one label of category 'hitl-stakeholder' (hitl:…)",
    );
  });

  test("the hitl flag with one or several facets is valid", () => {
    expect(check(...base, "hitl", "hitl:legal").valid).toBe(true);
    expect(check(...base, "hitl", "hitl:legal", "hitl:product").valid).toBe(
      true,
    );
  });

  test("a bogus stakeholder facet is rejected", () => {
    expect(errors(...base, "hitl", "hitl:bogus")).toContain(
      "unknown label: hitl:bogus",
    );
  });

  test("a flag that requires another flag is rejected alone, valid beside it", () => {
    expect(errors(...base, "operator-hands")).toContain(
      "'operator-hands' requires 'manual-ops' beside it",
    );
    expect(check(...base, "operator-hands", "manual-ops").valid).toBe(true);
    expect(check(...base, "manual-ops").valid).toBe(true);
  });
});

describe("the epic flag", () => {
  test("is a flag, not a type: an epic keeps its real type", () => {
    for (const type of taxonomy.types)
      expect(check(type, "small", "app", "area:api", "epic").valid).toBe(true);
    expect(errors("small", "app", "epic")).toContain("no type label");
  });

  test("composes with pattern labels on a defect epic", () => {
    expect(
      check("bug", "large", "app", "area:api", "epic", "pattern:off-by-one")
        .valid,
    ).toBe(true);
  });
});

describe("an epic by its issue type", () => {
  const epics = { epic: "epic", epicTypes: ["Epic"] };
  const typed = (nativeType: string | null, by = epics) => ({
    nativeType,
    epics: by,
  });
  const roadmap = [...base, "roadmap"];

  test("a requires naming the epic label is met by the label, or by an epic issue type", () => {
    expect(errors(...roadmap)).toContain("'roadmap' requires 'epic' beside it");
    expect(check(...roadmap, "epic").valid).toBe(true);
    for (const type of ["Epic", "epic"]) {
      const result = validateLabels(roadmap, taxonomy, undefined, typed(type));
      expect({ type, errors: result.errors }).toEqual({ type, errors: [] });
      expect(result.labels).toEqual(roadmap);
      expect(result.parsed.flags).toEqual(["roadmap"]);
    }
  });

  test("another issue type, or none listed, leaves it unmet", () => {
    for (const marker of [
      typed("Feature"),
      typed(null),
      typed("Epic", { epic: "epic", epicTypes: [] }),
    ])
      expect(
        validateLabels(roadmap, taxonomy, undefined, marker).errors,
      ).toContain("'roadmap' requires 'epic' beside it");
  });

  test("an issue typed Epic with no epic label passes beside its facets", () => {
    const result = validateLabels(
      ["app", "area:api", "roadmap"],
      taxonomy,
      { type: "feature", priority: 3, size: "small" },
      typed("Epic"),
    );
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  test("the command line reads the issue type and the repository's epic types", () => {
    const repo = mkdtempSync(join(tmpdir(), "validate-epic-type-"));
    mkdirSync(join(repo, ".config"));
    const overlay = join(repo, ".config", "jig.yaml");
    // Only this overlay: no user layer or JIG__ variable lists epic types.
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith("JIG__")),
      ),
      JIG_USER_LAYER: "off",
      JIG_CONSUMER_ROOT: repo,
      JIG_OVERLAY: overlay,
    };
    const spawn = (args: string[], stdin?: string) =>
      Bun.spawnSync(
        [process.execPath, script, "--taxonomy", fixture, ...args],
        {
          cwd: repo,
          env,
          stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
        },
      );
    writeFileSync(
      overlay,
      "issue_tracker:\n  labels:\n    epic_types: [Epic]\n",
    );
    expectSpawnExit(spawn(["--native-type", "Epic", ...roadmap]), 0);
    expectSpawnExit(spawn(["--native-type=Feature", ...roadmap]), 3);
    const issue = JSON.stringify({
      labels: ["app", "area:api", "roadmap"],
      type: "feature",
      priority: 2,
      size: "small",
      nativeType: "Epic",
    });
    expectSpawnExit(spawn([], issue), 0);
    expectSpawnExit(
      spawn([
        "--native-type",
        "Epic",
        "--type",
        "feature",
        "--priority",
        "2",
        "--size",
        "small",
        "app",
        "area:api",
        "roadmap",
      ]),
      0,
    );
    writeFileSync(overlay, "issue_tracker: {}\n");
    const unlisted = spawn(["--native-type", "Epic", ...roadmap]);
    expectSpawnExit(unlisted, 3);
    expect(unlisted.stdout.toString()).toContain(
      "'roadmap' requires 'epic' beside it",
    );
    writeFileSync(overlay, "issue_tracker:\n  labels:\n    epic_types: Epic\n");
    const broken = spawn(["--native-type", "Epic", ...roadmap]);
    expectSpawnExit(broken, 1);
    expect(broken.stderr.toString()).toContain("epic_types");
    expectSpawnExit(spawn(["--native-type"]), 2);
  });
});

describe("warnings", () => {
  test("more labels of a category than its max warn, without failing", () => {
    const result = check(
      ...base,
      "agent:backend",
      "agent:frontend",
      "agent:devops",
    );
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([
      "3 labels of category 'agent', more than its recommended 2",
    ]);
  });

  test("a recommended category with no label warns, without failing", () => {
    const result = check("feature", "small", "app");
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([
      "no label of category 'area' (labels beginning 'area:'); consider adding one",
    ]);
  });
});

describe("the type, size and priority as facets", () => {
  const facets = { type: "feature", size: "small", priority: 2 };
  const labels = ["app", "area:api"];

  test("a complete issue is valid, its facets beside its labels", () => {
    const result = validateLabels(labels, taxonomy, facets);
    expect(result.errors).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(result.valid).toBe(true);
  });

  test("asks for a priority, and names every facet and group an issue lacks", () => {
    expect(
      validateLabels(labels, taxonomy, { ...facets, priority: 0 }).errors,
    ).toEqual([
      "no priority (1 urgent, 2 high, 3 medium or 4 low): an issue without one is unranked, not low",
    ]);
    expect(validateLabels(["area:api"], taxonomy, {}).missing).toEqual([
      "type",
      "size",
      "priority",
      "repo",
    ]);
  });

  test("refuses a type or size label, and a value its facet does not have", () => {
    const result = validateLabels([...labels, "bug", "large"], taxonomy, {
      ...facets,
      type: "spike",
    });
    expect(result.errors).toEqual([
      "'bug' is a type: give it as the issue's type (type: bug), not as a label",
      "'spike' is not a type of the taxonomy (feature, bug, chore, docs)",
      "'large' is a size: give it as the issue's size (size: large), not as a label",
    ]);
  });
});

describe("a group not required on an epic", () => {
  const yaml = (group: string) =>
    [
      "version: 1",
      "types: [{ id: feature }]",
      "statuses: [{ id: todo }]",
      "flags:",
      "  - { id: epic, scope: container, fires: roll-up, apply_when: a container }",
      "groups:",
      group,
    ].join("\n");
  const sized = lintTaxonomyText(
    yaml(
      "  - { id: size, required: true, not_required_on: [epic], labels: [{ id: small }] }",
    ),
  ).taxonomy as Taxonomy;

  test("needs no label of the group on an issue carrying the flag", () => {
    expect(validateLabels(["feature", "epic"], sized).valid).toBe(true);
    expect(validateLabels(["feature"], sized).errors).toEqual([
      "no label of required group 'size' (one of: small)",
    ]);
    expect(
      validateLabels(["epic"], sized, { type: "feature", priority: 3 }).missing,
    ).toEqual([]);
  });

  test("an epic issue type lifts it too: no size, no group error, nothing missing", () => {
    const epicType = {
      nativeType: "Epic",
      epics: { epic: "epic", epicTypes: ["Epic"] },
    };
    const plain = { nativeType: "Feature", epics: epicType.epics };
    const result = validateLabels(["feature"], sized, undefined, epicType);
    expect(result.errors).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(validateLabels(["feature"], sized, undefined, plain).errors).toEqual(
      ["no label of required group 'size' (one of: small)"],
    );
    const faceted = validateLabels(
      [],
      sized,
      { type: "feature", priority: 3 },
      epicType,
    );
    expect(faceted.errors).toEqual([]);
    expect(faceted.missing).toEqual([]);
  });

  test("an epic issue type meets a category that requires the epic label", () => {
    const categorised = lintTaxonomyText(
      [
        "version: 1",
        "types: [{ id: feature }]",
        "statuses: [{ id: todo }]",
        "flags:",
        "  - { id: epic, scope: container, fires: roll-up, apply_when: a container }",
        "categories:",
        "  - { id: plan, prefix: 'plan:', requires: [epic], labels: [{ id: q1 }] }",
      ].join("\n"),
    ).taxonomy as Taxonomy;
    const by = { epic: "epic", epicTypes: ["Epic"] };
    expect(
      validateLabels(["feature", "plan:q1"], categorised).errors.join("\n"),
    ).toContain("epic");
    expect(
      validateLabels(["feature", "plan:q1"], categorised, undefined, {
        nativeType: "Epic",
        epics: by,
      }).errors,
    ).toEqual([]);
  });

  test("an epic kept as a type lifts the requirement as a flag does", () => {
    const typed = lintTaxonomyText(
      [
        "version: 1",
        "types: [{ id: feature }, { id: epic }]",
        "statuses: [{ id: todo }]",
        "groups:",
        "  - { id: size, required: true, not_required_on: [epic], labels: [{ id: small }] }",
      ].join("\n"),
    );
    expect(typed.problems).toEqual([]);
    const by = { epic: "epic", epicTypes: ["Epic"] };
    const result = validateLabels(
      [],
      typed.taxonomy as Taxonomy,
      { type: "epic", priority: 3 },
      { nativeType: "Epic", epics: by },
    );
    expect(result.errors).toEqual([]);
    expect(result.missing).toEqual([]);
  });

  test("the type facet lifts the requirement with no tracker type given", () => {
    const typed = lintTaxonomyText(
      [
        "version: 1",
        "types: [{ id: feature }, { id: epic }, { id: chore }]",
        "statuses: [{ id: todo }]",
        "groups:",
        "  - { id: size, required: true, not_required_on: [epic, chore], labels: [{ id: small }] }",
      ].join("\n"),
    ).taxonomy as Taxonomy;
    for (const type of ["epic", "chore"]) {
      const result = validateLabels([], typed, { type, priority: 3 });
      expect(result.errors).toEqual([]);
      expect(result.missing).toEqual([]);
    }
    const feature = validateLabels([], typed, { type: "feature", priority: 3 });
    expect(feature.missing).toEqual(["size"]);
  });

  test("names a flag the file lacks, or a group with no requirement to lift", () => {
    expect(
      lintTaxonomyText(
        yaml(
          "  - { id: size, required: true, not_required_on: [nope], labels: [{ id: small }] }",
        ),
      ).problems,
    ).toEqual([
      "group 'size' is not required on 'nope', which is neither a flag nor a type of this taxonomy",
    ]);
    expect(
      lintTaxonomyText(
        yaml(
          "  - { id: size, not_required_on: [epic], labels: [{ id: small }] }",
        ),
      ).problems,
    ).toEqual([
      "group 'size' has 'not_required_on:' but is not 'required: true', so there is no requirement to lift",
    ]);
  });
});

const run = (args: string[], options: { stdin?: string } = {}) =>
  Bun.spawnSync([process.execPath, script, ...args], {
    stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
  });

describe("the command line, given the facets", () => {
  test("takes them as options, or the issue tracker.ts create takes on stdin", () => {
    const flags = run([
      "--taxonomy",
      fixture,
      "--type",
      "feature",
      "--size=small",
      "--priority",
      "2",
      "app",
      "area:api",
    ]);
    expectSpawnExit(flags, 0);
    const issue = run(["--taxonomy", fixture], {
      stdin: JSON.stringify({
        title: "x",
        labels: ["app", "area:api"],
        type: "feature",
        size: "small",
      }),
    });
    expectSpawnExit(issue, 3);
    expect(issue.stdout.toString()).toContain("ERROR: no priority");
    const file = join(mkdtempSync(join(tmpdir(), "validate-input-")), "i.json");
    writeFileSync(
      file,
      JSON.stringify({ labels: ["app"], type: "bug", size: "xs", priority: 1 }),
    );
    expectSpawnExit(run(["--taxonomy", fixture, "--input", file]), 0);
    const bad = run(["--taxonomy", fixture, "--priority", "5", "app"]);
    expectSpawnExit(bad, 2);
  });
});

describe("the command line", () => {
  test("exit 0 on a valid set, 3 on an invalid one", () => {
    const valid = run(["--taxonomy", fixture, ...base]);
    expectSpawnExit(valid, 0);
    expect(valid.stdout.toString()).toContain("VALID (4 labels)");
    const invalid = run(["--taxonomy", fixture, ...base, "website"]);
    expectSpawnExit(invalid, 3);
    expect(invalid.stdout.toString()).toContain(
      "ERROR: more than one label of group 'repo'",
    );
  });

  test("warnings print and keep exit 0", () => {
    const out = run(["--taxonomy", fixture, "feature", "small", "app"]);
    expectSpawnExit(out, 0);
    expect(out.stdout.toString()).toContain("WARNING: no label of category");
  });

  test("--json prints valid, labels, fieldOnly, errors, warnings and parsed", () => {
    const out = run(["--json", "--taxonomy", fixture, ...base, "pattern:x"]);
    expectSpawnExit(out, 3);
    const result = JSON.parse(out.stdout.toString());
    expect(Object.keys(result)).toEqual([
      "valid",
      "labels",
      "fieldOnly",
      "errors",
      "warnings",
      "parsed",
      "missing",
    ]);
    expect(result.valid).toBe(false);
    expect(result.labels).toEqual([...base, "pattern:x"]);
    expect(result.parsed.categories.pattern).toEqual(["pattern:x"]);
  });

  test("the labels may come as a JSON array on stdin", () => {
    const out = run(["--taxonomy", fixture], {
      stdin: JSON.stringify(base),
    });
    expectSpawnExit(out, 0);
    for (const stdin of ["", "not json", '{"labels": "bug"}', "[]", "7"])
      expectSpawnExit(run(["--taxonomy", fixture], { stdin }), 2);
  });

  test("an unknown option or a --taxonomy without a path is a usage error", () => {
    expectSpawnExit(run(["--taxonomy", fixture, "--strict", "bug"]), 2);
    expectSpawnExit(run(["--taxonomy"]), 2);
  });

  test("a missing taxonomy, or one failing its lint, is exit 1", () => {
    const missing = run(["--taxonomy", join(tmpdir(), "absent.yaml"), "bug"]);
    expectSpawnExit(missing, 1);
    expect(missing.stderr.toString()).toContain("label taxonomy not found");
    const broken = run([
      "--taxonomy",
      join(
        import.meta.dir,
        "fixtures",
        "taxonomy",
        "bad",
        "category-requires-unknown.yaml",
      ),
      "feature",
    ]);
    expectSpawnExit(broken, 1);
    expect(broken.stderr.toString()).toContain("fails its lint");
  });

  test("without --taxonomy it reads issue_tracker.taxonomy, relative to the repository root", () => {
    const repo = mkdtempSync(join(tmpdir(), "validate-labels-"));
    mkdirSync(join(repo, ".config"));
    mkdirSync(join(repo, "docs"));
    copyFileSync(fixture, join(repo, "docs", "labels.yaml"));
    writeFileSync(
      join(repo, ".config", "jig.yaml"),
      "issue_tracker:\n  taxonomy: docs/labels.yaml\n",
    );
    const env = {
      ...process.env,
      JIG_CONSUMER_ROOT: repo,
      JIG_OVERLAY: join(repo, ".config", "jig.yaml"),
    };
    const configured = Bun.spawnSync([process.execPath, script, ...base], {
      cwd: repo,
      env,
      stdin: "ignore",
    });
    expectSpawnExit(configured, 0);
    writeFileSync(join(repo, ".config", "jig.yaml"), "issue_tracker: {}\n");
    const fallback = Bun.spawnSync([process.execPath, script, ...base], {
      cwd: repo,
      env,
      stdin: "ignore",
    });
    expectSpawnExit(fallback, 1);
    expect(fallback.stderr.toString()).toContain(
      join(repo, "label-taxonomy.yaml"),
    );
  });
});

describe("--check-tracker", () => {
  const capture = async (argv: string[], deps: Deps) => {
    const lines: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (line: string) => lines.push(line);
    console.error = (line: string) => lines.push(line);
    try {
      return { code: await main(argv, deps), out: lines.join("\n") };
    } finally {
      console.log = log;
      console.error = error;
    }
  };
  const tracker = (names: string[]): Deps => ({
    openTracker: () => ({
      listLabels: async () => names.map((name) => ({ name, group: null })),
    }),
    readStdin: async () => "",
  });

  test("keeps placement available when an epic type can satisfy the draft's label rules", () => {
    const initial = validateLabels(["roadmap"], taxonomy, {
      type: "feature",
      priority: 3,
      size: "small",
    });
    expect(initial.valid).toBe(false);
    expect(placementMayChangeInvalidity(initial, taxonomy)).toBe(true);
  });

  test("does not treat an absent category as a rule an epic could satisfy", () => {
    const initial = validateLabels([...base, "roadmap"], taxonomy);
    expect(initial.valid).toBe(false);
    expect(placementMayChangeInvalidity(initial, taxonomy)).toBe(true);

    const withoutCategory = validateLabels(base, taxonomy);
    expect(placementMayChangeInvalidity(withoutCategory, taxonomy)).toBe(false);
  });

  test("passes when every label names exactly one tracker label", async () => {
    const { code } = await capture(
      ["--check-tracker", "--taxonomy", fixture, ...base],
      tracker(["feature", "small", "app", "area:api", "bug"]),
    );
    expect(code).toBe(0);
  });

  test("uses Jira create-screen applicability for a filing draft", async () => {
    const argv = ["--check-tracker", "--json", "--taxonomy", fixture];
    const deps = (nativeType: string): Deps => ({
      openTracker: () => ({
        ...tracker(["app"]).openTracker(),
        filedAs: async () => ({ nativeType, labels: ["app"] }),
        unavailableFacets: async (type, requested) =>
          type === "Bug" ? requested.filter((facet) => facet === "size") : [],
      }),
      readStdin: async () =>
        JSON.stringify({
          title: "Draft",
          description: "",
          type: "bug",
          priority: 3,
          labels: ["app"],
        }),
    });

    expect((await capture(argv, deps("Bug"))).code).toBe(0);
    const task = await capture(argv, deps("Task"));
    expect(task.code).toBe(3);
    expect(JSON.parse(task.out).missing).toEqual(["size"]);
  });

  test("fails with exit 3, naming each label the tracker lacks, case included", async () => {
    const { code, out } = await capture(
      ["--check-tracker", "--json", "--taxonomy", fixture, ...base],
      tracker(["Feature", "small"]),
    );
    expect(code).toBe(3);
    const result = JSON.parse(out);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      "not in the tracker: feature, app, area:api (create them there, or fix the name; names match exactly, case included)",
    ]);
  });

  test("fails with exit 3, naming each label the tracker has more than once", async () => {
    const { code, out } = await capture(
      ["--check-tracker", "--json", "--taxonomy", fixture, ...base],
      tracker(["feature", "small", "app", "app", "area:api", "area:api"]),
    );
    expect(code).toBe(3);
    expect(JSON.parse(out).errors).toEqual([
      "more than one tracker label named: app, area:api (rename or merge them in the tracker so each name is one label)",
    ]);
  });

  test("an invalid label set is exit 3 without reading the tracker's labels", async () => {
    let opened = 0;
    const deps: Deps = {
      openTracker: () => ({
        listLabels: async () => {
          opened++;
          throw new Error("labels: alpha repeated across pages");
        },
      }),
      readStdin: async () => "",
    };
    const { code, out } = await capture(
      ["--check-tracker", "--json", "--taxonomy", fixture, ...base, "website"],
      deps,
    );
    expect(code).toBe(3);
    expect(JSON.parse(out).errors).toEqual([
      "more than one label of group 'repo': app, website (pick one)",
    ]);
    expect(opened).toBe(0);
  });

  const draftWithoutTracker = async (labels: string[]) => {
    let opened = 0;
    const result = await capture(
      ["--check-tracker", "--json", "--taxonomy", fixture],
      {
        openTracker: () => {
          opened++;
          throw new Error("Jira configuration is unavailable");
        },
        readStdin: async () =>
          JSON.stringify({
            title: "Draft",
            description: "",
            type: "bug",
            priority: 3,
            labels,
          }),
      },
    );
    return { ...result, opened: () => opened };
  };

  test("a draft's unrecoverable taxonomy errors are returned before opening its tracker", async () => {
    const { code, out, opened } = await draftWithoutTracker([
      "app",
      "website",
      "unknown",
    ]);
    expect(code).toBe(3);
    expect(JSON.parse(out).errors).toEqual([
      "unknown label: unknown (not in the taxonomy)",
      "no size (one of: xs, small, medium, large, xl)",
      "more than one label of group 'repo': app, website (pick one)",
    ]);
    expect(opened()).toBe(0);
  });

  test("a draft with an unrelated error does not open the tracker for an epic flag", async () => {
    const { code, out, opened } = await draftWithoutTracker([
      "app",
      "roadmap",
      "unknown",
    ]);
    expect(code).toBe(3);
    expect(JSON.parse(out).errors).toContain(
      "unknown label: unknown (not in the taxonomy)",
    );
    expect(opened()).toBe(0);
  });

  test("a draft's facet the screen does not exempt is exit 3 without listing labels; an exempt one still lists them", async () => {
    let listed = 0;
    const deps = (nativeType: string): Deps => ({
      openTracker: () => ({
        listLabels: async () => {
          listed++;
          return [{ name: "app", group: null }];
        },
        filedAs: async () => ({ nativeType, labels: ["app"] }),
        unavailableFacets: async (type, requested) =>
          type === "Bug" ? requested.filter((facet) => facet === "size") : [],
      }),
      readStdin: async () =>
        JSON.stringify({
          title: "Draft",
          description: "",
          type: "bug",
          priority: 3,
          labels: ["app"],
        }),
    });
    const argv = ["--check-tracker", "--json", "--taxonomy", fixture];
    const task = await capture(argv, deps("Task"));
    expect(task.code).toBe(3);
    expect(JSON.parse(task.out).missing).toEqual(["size"]);
    expect(listed).toBe(0);
    expect((await capture(argv, deps("Bug"))).code).toBe(0);
    expect(listed).toBe(1);
  });

  test("a tracker that cannot be read is exit 1, not a verdict", async () => {
    const { code, out } = await capture(
      ["--check-tracker", "--taxonomy", fixture, ...base],
      {
        openTracker: () => ({
          listLabels: async () => {
            throw new Error("unauthorized");
          },
        }),
        readStdin: async () => "",
      },
    );
    expect(code).toBe(1);
    expect(out).toContain("could not be read: unauthorized");
  });

  test("without the flag the tracker is never opened", async () => {
    const { code } = await capture(["--taxonomy", fixture, ...base], {
      openTracker: () => {
        throw new Error("opened");
      },
      readStdin: async () => "",
    });
    expect(code).toBe(0);
  });
});

describe("one-of prerequisites", () => {
  const constrained: Taxonomy = {
    ...taxonomy,
    categories: taxonomy.categories.map((category) =>
      category.id === "pattern"
        ? { ...category, requires: ["app"], requiresOneOf: ["bug", "epic"] }
        : category,
    ),
    flags: taxonomy.flags.map((flag) =>
      flag.id === "roadmap"
        ? { ...flag, requires: [], requiresOneOf: ["bug", "epic"] }
        : flag,
    ),
  };
  const labels = ["app", "area:api", "pattern:flaky", "roadmap"];
  const facets = { type: "feature", priority: 3, size: "small" };

  test("accepts a matching label, type facet, or native epic type", () => {
    expect(validateLabels([...labels, "small", "bug"], constrained).valid).toBe(
      true,
    );
    expect(
      validateLabels(labels, constrained, { ...facets, type: "bug" }).valid,
    ).toBe(true);
    expect(
      validateLabels(labels, constrained, facets, {
        nativeType: "Epic",
        epics: { epic: "epic", epicTypes: ["Epic"] },
      }).valid,
    ).toBe(true);
  });

  test("reports each unmet choice and keeps the separate all-of requirement", () => {
    const invalid = validateLabels(labels.slice(1), constrained, facets);
    expect(invalid.errors).toContain(
      "'pattern:flaky' requires one of 'bug', 'epic' beside it (category 'pattern')",
    );
    expect(invalid.errors).toContain(
      "'roadmap' requires one of 'bug', 'epic' beside it",
    );
    expect(invalid.errors).toContain(
      "pattern:flaky requires 'app' beside it (category 'pattern')",
    );
    expect(
      validateLabels(labels.slice(1), constrained, { ...facets, type: "bug" })
        .errors,
    ).toContain("pattern:flaky requires 'app' beside it (category 'pattern')");
  });

  test.each(["pattern:flaky", "roadmap"])(
    "keeps epic placement available for %s",
    (label) => {
      const invalid = validateLabels(
        ["app", "area:api", label],
        constrained,
        facets,
      );
      expect(invalid.valid).toBe(false);
      expect(placementMayChangeInvalidity(invalid, constrained)).toBe(true);
    },
  );
});
