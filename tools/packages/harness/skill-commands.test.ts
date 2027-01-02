// Scope: the scripts of the review and delivery skills run from the compiled
// harness, installed outside this checkout, as they ran at the last captured
// release: every script of each skill is there and refuses as it did, each
// skill's local work gives the same result in an equal repository, the skill
// itself reads the same, and the plugin holds no script of any of them.
import movedReviewDeliveryPaths from "../../../packages/harness/src/skills/audit/lib/moved-review-delivery-paths.json";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  loadReleases,
  type ReleaseRecord,
} from "../../design/hub-parity/baseline.ts";
import {
  observeSkill,
  UNKNOWN_ARGUMENT,
} from "../../design/hub-parity/release.ts";
import { git, isShipped } from "../../plugin/artifact.ts";
import {
  installInto,
  type Ran,
  runProgram,
  type Suite,
  startSuite,
} from "./suite.ts";

const ROOT = resolve(import.meta.dir, "..", "..", "..");
const PARITY = join(ROOT, "design", "hub-parity");
const GIT = unshimmedGit() ?? "git";
const DAY = "2026-01-02T03:04:05Z";

/** The skills this suite holds to the captured release. */
const SKILLS = [
  "change-areas",
  "changelog",
  "fix-ci",
  "reflect",
  "resolve-conflicts",
  "resolve-review-comments",
  "review",
  "review-reflections",
] as const;
type Skill = (typeof SKILLS)[number];

/** A person's home and repository, each run's own. */
interface Machine {
  readonly root: string;
  readonly repo: string;
  readonly env: Record<string, string>;
}

interface Told {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Declared skill-metadata differences from the captured release, keyed by skill name. */
const SKILL_DIFFERENCES: Readonly<
  Record<
    string,
    (
      want: ReleaseRecord["workflows"][number],
    ) => ReleaseRecord["workflows"][number]
  >
> = {
  // Multi-product changelogs (#5883) added changelog.products alongside changelog.file.
  changelog: (want) => {
    const output = want.result.output.replace(
      "sets changelog.file, except setup.",
      "sets changelog.file or changelog.products, except setup.",
    );
    return {
      ...want,
      result: {
        ...want.result,
        output,
        digest: new Bun.CryptoHasher("sha256").update(output).digest("hex"),
      },
    };
  },
};

/** Declared refusal differences from the captured release, keyed by `<skill>/<script>`. */
const DIFFERENCES: Readonly<Record<string, (told: Told) => Told>> = {
  // Explicit local review without a pull request came after the release.
  "resolve-review-comments/triage-ladder": (told) => ({
    ...told,
    stderr: told.stderr.replace(
      "[--round N | --pr N [--key KEY]] [--obligatory] [--config PATH]",
      "[--round N | --pr N [--key KEY]] [--local] [--obligatory]\n                       [--config PATH]",
    ),
  }),
};

type Step = readonly [skill: Skill, script: string, ...args: string[]];
type Runner = (m: Machine, step: Step, input?: string) => Promise<Ran>;

/** What differs between two runs of the same work: where it ran, when, and how the script was named. */
const normalise = (text: string, root: string): string =>
  text
    .split(root)
    .join("<root>")
    .replace(/bun <skill-dir>\/scripts\/([a-z-]+)\.ts/g, "jig skill S $1")
    .replace(/jig skill [a-z-]+ /g, "jig skill S ")
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>")
    .replace(/\b\d{8}T\d{6}Z-[0-9a-f]{16}\b/g, "<id>")
    .replace(/"elapsed_ms":\s*\d+/g, '"elapsed_ms": <ms>')
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
      "<id>",
    )
    .replace(
      /\b\d+\.\d+\.\d+(?:-dev(?:\.g[0-9a-f]{40})?(?:\.changed)?)?\b/g,
      "<version>",
    );

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the frozen release and the fixtures are POSIX",
  ),
)("the review and delivery skills in the installed harness", () => {
  let suite: Suite;
  let program: string;
  let record: ReleaseRecord;
  let frozen: string;
  let scratch: string;
  let bin: string;
  let made = 0;

  beforeAll(async () => {
    suite = await startSuite();
    const installed = await installInto(suite, "skill-commands");
    expectSpawnExit(installed.ran, 0, "installing the harness");
    program = installed.record().harness.path;
    const { records, problems } = loadReleases(PARITY);
    expect(problems).toEqual([]);
    const captured = records.find(({ tag }) => tag === "v0.442.5");
    if (captured === undefined)
      throw new Error(
        "the v0.442.5 release required for skill parity is missing",
      );
    record = captured;
    scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-skills-")));
    bin = join(scratch, "bin");
    mkdirSync(bin);
    symlinkSync(GIT, join(bin, "git"));
    symlinkSync("/bin/sh", join(bin, "sh"));
    frozen = join(scratch, "frozen");
    mkdirSync(frozen);
    const archive = Bun.spawnSync(
      [
        "sh",
        "-c",
        `git archive ${record.commit} plugin | tar -x -C "$1"`,
        "sh",
        frozen,
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(archive, 0, "archiving the captured release");
  }, 600_000);
  afterAll(() => {
    suite?.stop();
    if (scratch !== undefined)
      rmSync(scratch, { recursive: true, force: true });
  });

  /** An equal repository for each run: the same files and the same commits. */
  function machine(config: string, files: Record<string, string> = {}) {
    const root = join(scratch, `m${made++}`);
    const repo = join(root, "repo");
    mkdirSync(join(root, "home"), { recursive: true });
    mkdirSync(repo);
    const m: Machine = {
      root,
      repo,
      env: {
        HOME: join(root, "home"),
        JIG_HOME: join(root, "home", ".jig"),
        PATH: bin,
        TMPDIR: root,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
        GIT_AUTHOR_DATE: DAY,
        GIT_COMMITTER_DATE: DAY,
      },
    };
    inRepo(m, "init", "-q", "-b", "main");
    inRepo(m, "remote", "add", "origin", "https://github.com/acme/app.git");
    commit(m, { ".config/jig.yaml": config, ...files });
    return m;
  }

  function inRepo(m: Machine, ...args: string[]): Ran {
    const child = Bun.spawnSync([GIT, ...args], {
      cwd: m.repo,
      env: m.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: child.exitCode ?? -1,
      stdout: child.stdout.toString(),
      stderr: child.stderr.toString(),
    };
  }

  function write(m: Machine, files: Record<string, string>): void {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(m.repo, path)), { recursive: true });
      writeFileSync(join(m.repo, path), text);
    }
  }

  function commit(m: Machine, files: Record<string, string>): void {
    write(m, files);
    expectSpawnExit(inRepo(m, "add", "-A"), 0);
    expectSpawnExit(inRepo(m, "commit", "-q", "-m", "change"), 0);
  }

  const installedRun: Runner = (m, [skill, script, ...args], input) =>
    runProgram(program, ["skill", skill, script, ...args], {
      cwd: m.repo,
      env: m.env,
      ...(input === undefined ? {} : { input }),
    });

  const frozenRun: Runner = (m, [skill, script, ...args], input) =>
    runProgram(
      process.execPath,
      [
        "--no-env-file",
        `--config=${join(frozen, "plugin", "runtime", "bunfig.toml")}`,
        join(frozen, "plugin", "skills", skill, "scripts", `${script}.ts`),
        ...args,
      ],
      {
        cwd: m.repo,
        env: m.env,
        ...(input === undefined ? {} : { input }),
      },
    );

  /** A file of the frozen plugin, named as the harness names what it holds: from the plugin. */
  const withoutPlugin = (text: string): string =>
    text.split(`${join(frozen, "plugin")}/`).join("");

  /** Both programs' answers to the same work, without what names the run. */
  async function both(
    work: (run: Runner) => Promise<{ m: Machine; ran: Ran[] }>,
  ) {
    const told = async (run: Runner) => {
      const { m, ran } = await work(run);
      return ran.map((r) => ({
        exitCode: r.exitCode,
        stdout: normalise(withoutPlugin(r.stdout), m.root),
        stderr: normalise(withoutPlugin(r.stderr), m.root),
      }));
    };
    return { before: await told(frozenRun), after: await told(installedRun) };
  }

  for (const skill of SKILLS) {
    test(`${skill} reads as it did: the same description and arguments`, () => {
      const want = record.workflows.find((w) => w.id === `skill:${skill}`);
      if (want === undefined) throw new Error(`${record.tag} has no ${skill}`);
      const expected = (SKILL_DIFFERENCES[skill] ?? ((w) => w))(want);
      expect(observeSkill(join(ROOT, "plugin"), skill, (t) => t)).toEqual(
        expected,
      );
    });

    test(`every script of ${skill} is in the harness and refuses an unknown argument as it did`, async () => {
      const scripts = readdirSync(
        join(frozen, "plugin", "skills", skill, "scripts"),
      )
        .filter((name) => /^[a-z-]+\.ts$/.test(name))
        .filter((name) =>
          readFileSync(
            join(frozen, "plugin", "skills", skill, "scripts", name),
            "utf8",
          ).includes("import.meta.main"),
        )
        .map((name) => name.slice(0, -".ts".length));
      expect(scripts.length).toBeGreaterThan(0);
      for (const script of scripts) {
        const { before, after } = await both(async (run) => {
          const m = machine("gates: {command: make check}\n");
          return { m, ran: [await run(m, [skill, script, UNKNOWN_ARGUMENT])] };
        });
        const wanted = before.map(
          DIFFERENCES[`${skill}/${script}`] ?? ((told) => told),
        );
        expect([script, ...after]).toEqual([script, ...wanted]);
      }
    }, 240_000);
  }

  const CATALOG = `areas:
  api:
    title: The API
    category: service
    paths: ["api/**"]
    workspace: []
    impliedBy: []
    deployTier: none
    validation: {profile: area, ownTests: "make api"}
profiles:
  area: {localChecks: ["make check"], verificationChecks: ["make check"]}
`;

  test("change-areas resolves a change and checks the catalog", async () => {
    const { before, after } = await both(async (run) => {
      const m = machine(
        "gates: {command: make check}\ndrive: {change_areas_catalog: .config/change-areas.yaml}\n",
        {
          ".config/change-areas.yaml": CATALOG,
          "api/a.ts": "",
        },
      );
      expectSpawnExit(
        inRepo(m, "update-ref", "refs/remotes/origin/main", "HEAD"),
        0,
      );
      const ran = [await run(m, ["change-areas", "check"])];
      commit(m, { "api/a.ts": "export {};\n" });
      ran.push(
        await run(m, [
          "change-areas",
          "resolve",
          "--base",
          "main",
          "--format",
          "json",
        ]),
      );
      return { m, ran };
    });
    expect(after).toEqual(before);
    expect(after[1]).toMatchObject({ exitCode: 0, stderr: "" });
    expect(after[1]?.stdout).toContain("make api");
  });

  test("changelog checks a branch, lists the waiting notes and writes a release", async () => {
    const { before, after } = await both(async (run) => {
      const m = machine(
        "repository: {base_branch: main}\nchangelog: {file: CHANGELOG.md, version: {files: [{path: package.json, key: version}]}}\n",
        {
          "CHANGELOG.md":
            "# Changelog\n\nAll notable changes to this project will be documented in this file.\n\n## [Unreleased]\n",
          "package.json": '{\n  "name": "app",\n  "version": "1.0.0"\n}\n',
        },
      );
      expectSpawnExit(inRepo(m, "checkout", "-q", "-b", "work"), 0);
      commit(m, {
        "changes/a-fix.md":
          "---\nrelease: patch\n---\n\n### Fixed\n\n- The total is right again.\n",
      });
      return {
        m,
        ran: [
          await run(m, ["changelog", "check", "--base", "main"]),
          await run(m, ["changelog", "lint"]),
          await run(m, ["changelog", "status", "--json"]),
          await run(m, ["changelog", "release", "--date", "2026-01-02"]),
          inRepo(m, "diff"),
        ],
      };
    });
    expect(after).toEqual(before);
    expect(after[0]).toMatchObject({ exitCode: 0, stderr: "" });
    expect(after[4]?.stdout).toContain("The total is right again.");
  });

  test("fix-ci reads the repository's values and probes a failure on the base", async () => {
    const { before, after } = await both(async (run) => {
      const m = machine("gates: {command: make check}\n");
      return {
        m,
        ran: [
          await run(m, ["fix-ci", "consumer-config"]),
          await run(m, ["fix-ci", "probe-base", "--base", "main"]),
        ],
      };
    });
    expect(after).toEqual(before);
    expect(after[0]?.exitCode).toBe(0);
  });

  const FINDING = JSON.stringify({
    kind: "error",
    severity: "medium",
    class: "instruction-missing-precondition",
    target: { scope: "repository", name: "AGENTS.md" },
    title: "The setup step assumed a running database",
    description:
      "The instructions never say the database must be started first.",
    suggested_fix: "Add the start command to the setup section.",
  });

  test("reflect notes and stores a finding, and review-reflections reads it", async () => {
    const { before, after } = await both(async (run) => {
      const m = machine("gates: {command: make check}\n");
      mkdirSync(m.env.JIG_HOME ?? "", { recursive: true });
      writeFileSync(
        join(m.env.JIG_HOME ?? "", "jig.yaml"),
        `reflection:\n  path: ${JSON.stringify(join(m.root, "store"))}\n`,
      );
      return {
        m,
        ran: [
          await run(m, ["reflect", "journal", "note"], FINDING),
          await run(m, ["reflect", "reflect", "contribute"]),
          await run(m, ["review-reflections", "review", "load"]),
        ],
      };
    });
    expect(after).toEqual(before);
    expect(after.map((r) => r.exitCode)).toEqual([0, 0, 0]);
    expect(after[2]?.stdout).toContain("instruction-missing-precondition");
  });

  test("resolve-conflicts maps, records, checks and replays a merge", async () => {
    const { before, after } = await both(async (run) => {
      const m = machine("gates: {command: make check}\n", {
        "a.txt": "one\ntwo\nthree\n",
      });
      expectSpawnExit(inRepo(m, "checkout", "-q", "-b", "feature"), 0);
      commit(m, { "a.txt": "one\ntheirs\nthree\n" });
      expectSpawnExit(inRepo(m, "checkout", "-q", "main"), 0);
      commit(m, { "a.txt": "one\nours\nthree\n" });
      expectSpawnExit(inRepo(m, "merge", "feature"), 1);
      const ran = [
        await run(m, ["resolve-conflicts", "conflict-map", "--json"]),
      ];
      write(m, { "a.txt": "one\nours\ntheirs\nthree\n" });
      expectSpawnExit(inRepo(m, "add", "a.txt"), 0);
      ran.push(
        await run(m, ["resolve-conflicts", "record", "a.txt", "combined"]),
        await run(m, ["resolve-conflicts", "check-resolution", "--message"]),
      );
      expectSpawnExit(inRepo(m, "commit", "-q", "--no-edit"), 0);
      ran.push(
        await run(m, ["resolve-conflicts", "events"]),
        await run(m, ["resolve-conflicts", "history", "--json", "--all"]),
      );
      return { m, ran };
    });
    expect(after).toEqual(before);
    expect(after.map((r) => r.exitCode)).toEqual([0, 0, 0, 0, 0]);
    // The cause list its accuracy is measured with travels inside the program.
    expect(JSON.parse(after[4]?.stdout ?? "").confidence).not.toBeNull();
  });

  test("resolve-review-comments reads the configuration and says where a deferral goes", async () => {
    const { before, after } = await both(async (run) => {
      const m = machine(
        "gates: {command: make check}\nreview: {bots: ['example-review[bot]']}\n",
      );
      return {
        m,
        ran: [
          await run(m, ["resolve-review-comments", "consumer-config"]),
          await run(m, ["resolve-review-comments", "jig-config", "review"]),
          await run(m, ["resolve-review-comments", "defer-in-pr", "route"]),
        ],
      };
    });
    expect(after).toEqual(before);
    expect(after[0]?.stdout).toContain("example-review[bot]");
  });

  test("review selects the lenses a change calls for, its own seed lens included", async () => {
    const { before, after } = await both(async (run) => {
      const m = machine("gates: {command: make check}\n", {
        "src/a.py": "x = 1\n",
      });
      commit(m, { "src/a.py": "try:\n  x = 1\nexcept ValueError:\n  pass\n" });
      const changed = join(m.root, "changed.txt");
      const diff = join(m.root, "change.diff");
      writeFileSync(changed, "src/a.py\0");
      writeFileSync(diff, inRepo(m, "diff", "HEAD~1").stdout);
      return {
        m,
        ran: [
          await run(m, ["review", "select-lenses", changed, diff, "--json"]),
        ],
      };
    });
    // The plugin holds its lenses in its shared folder, so `file` says so.
    const placed = before.map((one) => ({
      ...one,
      stdout: one.stdout.replace(
        "skills/review/lenses/",
        "shared/review-lenses/lenses/",
      ),
    }));
    expect(after).toEqual(placed);
    expect(after[0]?.stdout).toContain("jig.swallowed-failure");
  });

  test("the audit's legacy script inventory matches the captured release", () => {
    const paths = SKILLS.flatMap((skill) =>
      [
        ...new Bun.Glob("**/*.ts").scanSync(
          join(frozen, "plugin", "skills", skill, "scripts"),
        ),
      ]
        .filter((path) => !path.split("/").includes("__tests__"))
        .map((path) => `skills/${skill}/scripts/${path}`),
    );
    expect(movedReviewDeliveryPaths).toEqual(paths.sort());
  });

  test("the plugin holds no script of these skills", () => {
    const shipped = git(ROOT, ["ls-files", "-z", "--", "plugin/skills"])
      .split("\0")
      .filter((path) => isShipped(path) && existsSync(join(ROOT, path)));
    const scripts = shipped.filter(
      (path) =>
        SKILLS.some((skill) => path.startsWith(`plugin/skills/${skill}/`)) &&
        (/\.(?:[cm]?[jt]sx?|sh|py)$/.test(path) || path.includes("/scripts/")),
    );
    expect(scripts).toEqual([]);
  });
});
