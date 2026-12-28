/**
 * Consumer-declared catalog field extensions (`drive.change_areas_fields` in
 * `.config/jig.yaml`) across the pre-pull-request resolver (`resolve.ts`) and
 * the change-area checker (`check.ts`), including Jig's own catalog.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { commit, git, repository, run as rawRun, write } from "./helpers.ts";

setDefaultTimeout(30000);

const run: typeof rawRun = (root, script, args, opts = {}) =>
  rawRun(root, script, args, {
    ...opts,
    env: { JIG_USER_LAYER: "off", ...opts.env },
  });

const CATALOG = `profiles:
  deep:
    localChecks: ["echo local"]
    verificationChecks: ["echo verify"]
areas:
  core:
    title: "Core"
    category: library
    paths: ["src/**"]
    workspace: []
    impliedBy: []
    deployTier: none
    reviewRisk: high
    owners: ["platform"]
    validation:
      profile: deep
      separateSuite: true
      runner: remote
    review:
      skills: ["security-review"]
`;

const CONFIG = `drive:
  change_areas_catalog: .config/change-areas.yaml
  change_areas_fields:
    area:
      reviewRisk: [high]
      owners: "string[]"
    validation:
      separateSuite: boolean
      runner: string
`;

function consumerRepo(config = CONFIG, catalog = CATALOG): string {
  const root = repository({
    ".config/jig.yaml": config,
    ".config/change-areas.yaml": catalog,
    "src/app.ts": "export const v = 1;\n",
  });
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  return root;
}

describe("pre-pull-request resolver (resolve.ts) with declared extensions", () => {
  test("accepts declared extensions in --worktree, --files, and --no-validation modes", () => {
    const root = consumerRepo();
    git(root, "checkout", "-q", "-b", "feature");
    commit(root, { "src/app.ts": "export const v = 2;\n" }, "edit");

    const worktree = run(root, "resolve.ts", [
      "--worktree",
      "--base",
      "origin/main",
    ]);
    expectSpawnExit(worktree, 0);
    const wtJson = JSON.parse(worktree.stdout);
    expect(wtJson.seedAreas).toEqual(["core"]);
    expect(wtJson.areas).toEqual(["core"]);
    expect(wtJson.reviewSkills).toEqual(["security-review"]);
    expect(wtJson.validation.profiles).toEqual(["deep"]);

    const piped = run(
      root,
      "resolve.ts",
      ["--files", "-", "--format", "json", "--no-validation"],
      { input: "src/app.ts\n" },
    );
    expectSpawnExit(piped, 0);
    expect(JSON.parse(piped.stdout).reviewSkills).toEqual(["security-review"]);
    expect(JSON.parse(piped.stdout).validation).toBeNull();
  });

  test("still reports undeclared fields and invalid declared values with name and place", () => {
    const root = consumerRepo(
      CONFIG,
      CATALOG.replace(
        "    reviewRisk: high\n",
        "    reviewRisk: high\n    typoField: true\n",
      ).replace(
        "      runner: remote\n",
        "      runner: remote\n      bogus: 1\n",
      ),
    );
    const undeclared = run(root, "resolve.ts", ["--files", "-"], {
      input: "src/app.ts\n",
    });
    expectSpawnExit(undeclared, 2);
    expect(undeclared.stderr).toContain(".config/change-areas.yaml");
    expect(undeclared.stderr).toContain("core: unknown field `typoField`");
    expect(undeclared.stderr).toContain(
      "core: unknown field `validation.bogus`",
    );

    write(
      root,
      ".config/change-areas.yaml",
      CATALOG.replace("reviewRisk: high", "reviewRisk: low"),
    );
    const wrongValue = run(root, "resolve.ts", ["--files", "-"], {
      input: "src/app.ts\n",
    });
    expectSpawnExit(wrongValue, 2);
    expect(wrongValue.stderr).toContain(
      'core: reviewRisk `"low"` is not one of high',
    );
  });

  test("refuses malformed drive.change_areas_fields configuration with exit 2", () => {
    for (const [snippet, expected] of [
      [
        "drive:\n  change_areas_catalog: .config/change-areas.yaml\n  change_areas_fields: bad\n",
        "drive.change_areas_fields must be a mapping",
      ],
      [
        "drive:\n  change_areas_catalog: .config/change-areas.yaml\n  change_areas_fields:\n    areas:\n      reviewRisk: [high]\n",
        "drive.change_areas_fields.areas is not a known key",
      ],
      [
        "drive:\n  change_areas_catalog: .config/change-areas.yaml\n  change_areas_fields:\n    area:\n      paths: string\n",
        "drive.change_areas_fields.area.paths",
      ],
      [
        "drive:\n  change_areas_catalog: .config/change-areas.yaml\n  change_areas_fields:\n    area:\n      reviewRisk: []\n",
        "drive.change_areas_fields.area.reviewRisk",
      ],
    ] as const) {
      const root = consumerRepo(snippet);
      const result = run(root, "resolve.ts", ["--files", "-"], {
        input: "src/app.ts\n",
      });
      expectSpawnExit(result, 2);
      expect(result.stderr).toContain(expected);
      expect(result.stderr).toContain(".config/jig.yaml");
    }
  });
});

describe("change-area checker (check.ts) with declared extensions", () => {
  test("accepts declared extensions and still reports undeclared fields and invalid values", () => {
    const root = consumerRepo();
    const ok = run(root, "check.ts", []);
    expectSpawnExit(ok, 0);
    expect(ok.stdout).toContain("is valid");

    write(
      root,
      ".config/change-areas.yaml",
      CATALOG.replace(
        "    reviewRisk: high\n",
        "    reviewRisk: high\n    typoField: true\n",
      ).replace(
        "      runner: remote\n",
        "      runner: remote\n      bogus: 1\n",
      ),
    );
    const undeclared = run(root, "check.ts", []);
    expectSpawnExit(undeclared, 1);
    expect(undeclared.stderr).toContain(".config/change-areas.yaml");
    expect(undeclared.stderr).toContain("core: unknown field `typoField`");
    expect(undeclared.stderr).toContain(
      "core: unknown field `validation.bogus`",
    );

    write(
      root,
      ".config/change-areas.yaml",
      CATALOG.replace("reviewRisk: high", "reviewRisk: low"),
    );
    const wrongValue = run(root, "check.ts", []);
    expectSpawnExit(wrongValue, 1);
    expect(wrongValue.stderr).toContain(
      'core: reviewRisk `"low"` is not one of high',
    );
  });

  test("refuses malformed drive.change_areas_fields configuration with exit 2", () => {
    const root = consumerRepo(
      "drive:\n  change_areas_catalog: .config/change-areas.yaml\n  change_areas_fields:\n    validation:\n      profile: string\n",
    );
    const result = run(root, "check.ts", []);
    expectSpawnExit(result, 2);
    expect(result.stderr).toContain(
      "drive.change_areas_fields.validation.profile",
    );
    expect(result.stderr).toContain(".config/jig.yaml");
  });
});

describe("standalone, timestamp, and layer-attribution edge cases", () => {
  test("rejects YAML timestamps at drive, change_areas_fields, area, and validation", () => {
    for (const [snippet, expected] of [
      ["drive: 2026-12-26\n", "drive must be a mapping"],
      [
        "drive:\n  change_areas_catalog: .config/change-areas.yaml\n  change_areas_fields: 2026-12-26\n",
        "drive.change_areas_fields must be a mapping",
      ],
      [
        "drive:\n  change_areas_catalog: .config/change-areas.yaml\n  change_areas_fields:\n    area: 2026-12-26\n",
        "drive.change_areas_fields.area must be a mapping",
      ],
      [
        "drive:\n  change_areas_catalog: .config/change-areas.yaml\n  change_areas_fields:\n    validation: 2026-12-26\n",
        "drive.change_areas_fields.validation must be a mapping",
      ],
    ] as const) {
      const root = consumerRepo(snippet);
      const res = run(root, "resolve.ts", ["--files", "-"], {
        input: "src/app.ts\n",
      });
      expectSpawnExit(res, 2);
      expect(res.stderr).toContain(expected);
      const chk = run(root, "check.ts", []);
      expectSpawnExit(chk, 2);
      expect(chk.stderr).toContain(expected);
    }
  });

  test("explicit --catalog remains standalone when .config/jig.yaml is broken", () => {
    const builtinCatalog = `areas:
  core:
    title: "Core"
    category: library
    paths: ["src/**"]
    workspace: []
    impliedBy: []
    deployTier: none
`;
    const root = consumerRepo("drive:\n  broken: [unclosed\n", builtinCatalog);
    const res = run(
      root,
      "resolve.ts",
      [
        "--catalog",
        ".config/change-areas.yaml",
        "--files",
        "-",
        "--no-validation",
      ],
      { input: "src/app.ts\n" },
    );
    expectSpawnExit(res, 0);
    expect(JSON.parse(res.stdout).seedAreas).toEqual(["core"]);

    const chk = run(root, "check.ts", [
      "--catalog",
      ".config/change-areas.yaml",
    ]);
    expectSpawnExit(chk, 0);
    expect(chk.stdout).toContain("is valid");
  });

  test("blames the user layer, not a higher sibling repository layer, for a bad special-character field name", () => {
    const root = consumerRepo();
    const jigHome = join(root, ".tmp-jig-home");
    write(
      root,
      ".tmp-jig-home/jig.yaml",
      'drive:\n  change_areas_fields:\n    area:\n      "build+mode": number\n',
    );
    const res = rawRun(root, "resolve.ts", ["--files", "-"], {
      input: "src/app.ts\n",
      // Empty reads the user layer, whatever this process was started with.
      env: { JIG_HOME: jigHome, JIG_USER_LAYER: "" },
    });
    expectSpawnExit(res, 2);
    expect(res.stderr).toContain('drive.change_areas_fields.area."build+mode"');
    expect(res.stderr).toContain(".tmp-jig-home/jig.yaml");
    expect(res.stderr).not.toContain(".config/jig.yaml");
  });
});

describe("Jig's own repository catalog", () => {
  const repoRoot = join(import.meta.dir, "../../../..");

  test("loads in change-areas resolve and check through declared extensions", () => {
    const resolved = run(
      repoRoot,
      "resolve.ts",
      ["--files", "-", "--format", "json", "--no-validation"],
      { input: "plugin/shared/change-areas/catalog.ts\n" },
    );
    expectSpawnExit(resolved, 0);
    expect(JSON.parse(resolved.stdout).seedAreas).toContain("change-areas");

    const checked = run(repoRoot, "check.ts", []);
    expectSpawnExit(checked, 0);
    expect(checked.stdout).toContain("is valid");
  });
});
