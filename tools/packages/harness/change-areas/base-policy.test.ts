/**
 * Where a base is given, the fields a catalog may use and the catalog that
 * classifies the change come from that base, never from the change itself:
 * a branch cannot declare a field for itself, nor move its own files to a
 * cheaper area. Through each documented way in to the resolver.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  commit,
  git,
  repository,
  run as rawRun,
  temporary,
  write,
} from "./helpers.ts";

setDefaultTimeout(30000);

const run: typeof rawRun = (root, script, args, opts = {}) =>
  rawRun(root, script, args, {
    ...opts,
    env: { JIG_USER_LAYER: "off", ...opts.env },
  });

const CONFIG_PATH = ".config/jig.yaml";
const CATALOG_PATH = ".config/change-areas.yaml";

const PLAIN_CONFIG = `drive:
  change_areas_catalog: ${CATALOG_PATH}
`;
const DECLARING_CONFIG = `${PLAIN_CONFIG}  change_areas_fields:
    area:
      reviewRisk: [high]
`;

const catalog = (area: string, extra = "") => `profiles:
  deep:
    localChecks: ["echo local"]
    verificationChecks: ["echo verify"]
areas:
  ${area}:
    title: "Area"
    category: library
    paths: ["src/**"]
    workspace: []
    impliedBy: []
    deployTier: none
${extra}`;
const CORE = catalog("core", '    review: { skills: ["security-review"] }\n');
const CORE_WITH_FIELD = `${CORE}    reviewRisk: high\n`;
/** What a change would like to be: another area, and no review owed. */
const SELF_SERVED = catalog("harmless", "    reviewRisk: high\n");

type Files = Record<string, string>;

/** A repository whose `origin/main` holds `base`, on a branch that adds `change`. */
function changed(base: Files, change: Files): string {
  const root = repository({ "src/app.ts": "export const v = 1;\n", ...base });
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(root, "checkout", "-q", "-b", "feature");
  commit(root, { "src/app.ts": "export const v = 2;\n", ...change }, "change");
  return root;
}

interface WayIn {
  name: string;
  args: string[];
  env?: Record<string, string>;
  input?: string;
}

/** Each documented call of the resolver that gives a base. */
const WAYS_IN: WayIn[] = [
  {
    name: "the workspace change (change-areas, file-issue)",
    args: ["--worktree", "--base", "origin/main"],
  },
  { name: "a pull request by its base", args: ["--base", "main"] },
  {
    name: "the pull request job (`resolve --format gha`)",
    args: ["--format", "gha"],
    env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" },
  },
  {
    name: "a file list with its base (followup)",
    args: ["--files", "-", "--no-validation", "--base", "origin/main"],
    input: "src/app.ts\n",
  },
];

const call = (root: string, way: WayIn) =>
  run(root, "resolve.ts", way.args, {
    ...(way.env === undefined ? {} : { env: way.env }),
    ...(way.input === undefined ? {} : { input: way.input }),
  });

describe.each(WAYS_IN)("with a base: $name", (way) => {
  test("a field declared only by the change is refused as the base refuses it", () => {
    const undeclared = changed(
      { [CONFIG_PATH]: PLAIN_CONFIG, [CATALOG_PATH]: CORE_WITH_FIELD },
      {},
    );
    const before = call(undeclared, way);
    expectSpawnExit(before, 2);
    const selfDeclared = changed(
      { [CONFIG_PATH]: PLAIN_CONFIG, [CATALOG_PATH]: CORE_WITH_FIELD },
      { [CONFIG_PATH]: DECLARING_CONFIG },
    );
    const after = call(selfDeclared, way);
    expectSpawnExit(after, 2);
    expect(after.stderr).toContain("core: unknown field `reviewRisk`");
    expect(after.stderr).toContain(`${CATALOG_PATH} at the base origin/main`);
    expect(after.stdout).toBe("");
  });

  test("the base's catalog classifies a change that rewrites the catalog", () => {
    const root = changed(
      { [CONFIG_PATH]: PLAIN_CONFIG, [CATALOG_PATH]: CORE },
      { [CONFIG_PATH]: DECLARING_CONFIG, [CATALOG_PATH]: SELF_SERVED },
    );
    const result = call(root, way);
    expectSpawnExit(result, 0);
    expect(result.stdout).toContain("core");
    expect(result.stdout).not.toContain("harmless");
  });

  test("a base without a catalog is refused with what to do", () => {
    const root = changed(
      {},
      { [CONFIG_PATH]: DECLARING_CONFIG, [CATALOG_PATH]: CORE_WITH_FIELD },
    );
    const result = call(root, way);
    expectSpawnExit(result, 2);
    expect(result.stderr).toContain(
      "the base origin/main sets no drive.change_areas_catalog",
    );
    expect(result.stderr).toContain("to the base in a change of their own");
    expect(result.stdout).toBe("");
  });

  test("a base this clone does not hold is refused with how to fetch it", () => {
    const root = changed(
      { [CONFIG_PATH]: PLAIN_CONFIG, [CATALOG_PATH]: CORE },
      {},
    );
    git(root, "update-ref", "-d", "refs/remotes/origin/main");
    const result = call(root, way);
    expectSpawnExit(result, 1);
    expect(result.stderr).toContain("git fetch origin main");
    expect(result.stdout).toBe("");
  });
});

const WORKTREE = ["--worktree", "--base", "origin/main"];

describe("what the base decides", () => {
  test("fields the base declares are accepted, and the change's edits are named", () => {
    const root = changed(
      { [CONFIG_PATH]: DECLARING_CONFIG, [CATALOG_PATH]: CORE_WITH_FIELD },
      { [CONFIG_PATH]: PLAIN_CONFIG },
    );
    const result = run(root, "resolve.ts", WORKTREE);
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout).reviewSkills).toEqual(["security-review"]);
    expect(result.stderr).toContain(`this change edits ${CONFIG_PATH}`);
    expect(result.stderr).toContain("origin/main");
  });

  test("edits not committed yet decide nothing either", () => {
    const root = changed(
      { [CONFIG_PATH]: PLAIN_CONFIG, [CATALOG_PATH]: CORE },
      {},
    );
    write(root, CONFIG_PATH, DECLARING_CONFIG);
    write(root, CATALOG_PATH, SELF_SERVED);
    const result = run(root, "resolve.ts", WORKTREE);
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout).seedAreas).toEqual(["core"]);
  });

  test("a catalog the base names but does not hold as a file is refused", () => {
    const root = changed(
      { [CONFIG_PATH]: PLAIN_CONFIG },
      { [CATALOG_PATH]: CORE },
    );
    const missing = run(root, "resolve.ts", WORKTREE);
    expectSpawnExit(missing, 2);
    expect(missing.stderr).toContain(
      `the base origin/main has no ${CATALOG_PATH}`,
    );

    const linked = repository({
      [CONFIG_PATH]: PLAIN_CONFIG,
      "areas.yaml": CORE,
    });
    symlinkSync("../areas.yaml", join(linked, CATALOG_PATH));
    git(linked, "add", "-A");
    git(linked, "commit", "-qm", "link");
    git(linked, "update-ref", "refs/remotes/origin/main", "HEAD");
    const link = run(linked, "resolve.ts", WORKTREE);
    expectSpawnExit(link, 2);
    expect(link.stderr).toContain(`${CATALOG_PATH} is not a regular file`);
  });

  test("a configuration file JIG_OVERLAY names inside the repository is the base's too", () => {
    const root = changed(
      { "team/jig.yaml": PLAIN_CONFIG, [CATALOG_PATH]: CORE_WITH_FIELD },
      { "team/jig.yaml": DECLARING_CONFIG },
    );
    for (const overlay of ["team/jig.yaml", join(root, "team/jig.yaml")]) {
      const inside = run(root, "resolve.ts", WORKTREE, {
        env: { JIG_OVERLAY: overlay },
      });
      expectSpawnExit(inside, 2);
      expect(inside.stderr).toContain("core: unknown field `reviewRisk`");
    }
    // One outside the repository is the host's own, which no change edits.
    const host = temporary();
    write(host, "jig.yaml", DECLARING_CONFIG);
    const outside = run(root, "resolve.ts", WORKTREE, {
      env: { JIG_OVERLAY: join(host, "jig.yaml") },
    });
    expectSpawnExit(outside, 0);
  });

  test("an absolute catalog path inside the repository is read from the base", () => {
    const root = changed(
      { [CATALOG_PATH]: CORE },
      { [CATALOG_PATH]: SELF_SERVED },
    );
    const result = run(root, "resolve.ts", WORKTREE, {
      env: { JIG__DRIVE__CHANGE_AREAS_CATALOG: join(root, CATALOG_PATH) },
    });
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout).seedAreas).toEqual(["core"]);
  });
});

describe("what stays as it was", () => {
  const selfDeclared = () =>
    changed(
      { [CONFIG_PATH]: PLAIN_CONFIG, [CATALOG_PATH]: CORE },
      { [CONFIG_PATH]: DECLARING_CONFIG, [CATALOG_PATH]: SELF_SERVED },
    );

  test("a check of the catalog alone reads the checkout", () => {
    const root = selfDeclared();
    expectSpawnExit(run(root, "check.ts", []), 0);
    expectSpawnExit(
      run(root, "check.ts", [], {
        env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" },
      }),
      0,
    );
    write(root, CONFIG_PATH, PLAIN_CONFIG);
    const undeclared = run(root, "check.ts", []);
    expectSpawnExit(undeclared, 1);
    expect(undeclared.stderr).toContain("unknown field `reviewRisk`");
  });

  test("a static projection in a pull request job shows the checkout's catalog, or the base's when one is given", () => {
    const root = selfDeclared();
    const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" };
    const own = run(root, "resolve.ts", ["--format", "dorny"], { env });
    expectSpawnExit(own, 0);
    expect(own.stdout).toContain("harmless:");
    const based = run(root, "resolve.ts", [
      "--format",
      "dorny",
      "--base",
      "main",
    ]);
    expectSpawnExit(based, 0);
    expect(based.stdout).toContain("core:");
  });

  test("an explicit catalog, and a composer's fields, are taken as given", () => {
    const root = selfDeclared();
    write(root, "own.yaml", catalog("named"));
    const explicit = run(root, "resolve.ts", [
      ...WORKTREE,
      "--catalog",
      "own.yaml",
    ]);
    expectSpawnExit(explicit, 0);
    expect(JSON.parse(explicit.stdout).seedAreas).toEqual(["named"]);

    const composed = changed(
      { [CONFIG_PATH]: PLAIN_CONFIG, [CATALOG_PATH]: CORE_WITH_FIELD },
      { [CATALOG_PATH]: SELF_SERVED },
    );
    const composer = join(temporary(), "composer.ts");
    const cli = join(
      import.meta.dir,
      "../../../../plugin/shared/change-areas/cli.ts",
    );
    write(
      join(composer, ".."),
      "composer.ts",
      `import { runCli } from ${JSON.stringify(cli)};
process.exit(await runCli(process.argv.slice(2), { fields: { area: { reviewRisk: ["high"] } } }));
`,
    );
    const result = run(composed, composer, WORKTREE);
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout).seedAreas).toEqual(["core"]);
  });
});

test("the file-issue skill resolves its diff with a base", () => {
  const skill = readFileSync(
    join(import.meta.dir, "../../../../plugin/skills/file-issue/SKILL.md"),
    "utf8",
  );
  expect(skill).toContain(`skill change-areas resolve ${WORKTREE.join(" ")}\n`);
});
