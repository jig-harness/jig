// Scope: the scripts of the planning, audit and authoring skills run from the
// compiled harness, installed outside this checkout, as they ran at the last
// captured release: every script of each skill is there and refuses as it did,
// each skill's local work gives the same result in an equal repository, the
// skill itself reads the same, and the plugin holds no script of any of them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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
import { child, snapshot } from "./plan-epic/fixtures.ts";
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
const FIXTURES = join(ROOT, "tools", "packages", "harness");
const TAXONOMY = readFileSync(
  join(FIXTURES, "file-issue", "fixtures", "validator", "label-taxonomy.yaml"),
  "utf8",
);
const DAY = "2026-01-02T03:04:05Z";

/** The skills this suite holds to the captured release. */
const SKILLS = [
  "accept-epic",
  "adr",
  "audit",
  "code-stats",
  "decide",
  "descar",
  "design-brief-builder",
  "docs",
  "explain",
  "file-issue",
  "jig",
  "orchestrate",
  "plan-epic",
  "priorities",
  "red-team",
  "work-batch",
] as const;
type Skill = (typeof SKILLS)[number];

/** The one skill that does less than at the captured release: its shortlist and its progress review left with the dispatcher. */
const REDUCED = { skill: "priorities", without: " | shortlist | review" };
/** Its refusals without the usage lines of what it no longer does. */
const withoutReduced = (text: string): string =>
  text.replace(/^ *priorities\.ts (?:shortlist|review) .*\n/gm, "");

/** A person's home and repository, each run's own. */
interface Machine {
  readonly root: string;
  readonly repo: string;
  readonly env: Record<string, string>;
}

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
    .replace(/(?<![\d.])\d+\.\d+\.\d+\b/g, "<version>")
    .replace(/\bjig-audit-\w{6}\b/g, "jig-audit-<id>")
    // The criteria catalogue grows between releases; parity is in how the
    // program runs, not in how many criteria the draft counts.
    .replace(
      /\d+ decided by probes, \d+ left not examined (.*?), \d+ to score/g,
      "<n> decided by probes, <n> left not examined $1, <n> to score",
    )
    .replace(/^\d+ problem\(s\):/gm, "<n> problem(s):")
    .replace(/^\d+ criteria not examined\.$/gm, "<n> criteria not examined.");

/** `text` escaped so it matches literally when it is a regular expression's source. */
const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

/** The audit criteria ids a plugin tree ships, as `M7/criterion-id`. */
function criteriaIds(pluginDir: string): Set<string> {
  const ids = new Set<string>();
  const dir = join(pluginDir, "skills", "audit", "criteria");
  for (const file of globSync("*.yaml", { cwd: dir })) {
    const module = basename(file).split("-")[0];
    for (const m of readFileSync(join(dir, file), "utf8").matchAll(
      /^\s*- id:\s*([a-z0-9-]+)\s*$/gm,
    ))
      ids.add(`${module}/${m[1]}`);
  }
  return ids;
}

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the frozen release and the fixtures are POSIX",
  ),
)("the planning, audit and authoring skills in the installed harness", () => {
  let suite: Suite;
  let program: string;
  /** Where the installation record is, which names the installed plugin. */
  let recordFile: string;
  let record: ReleaseRecord;
  let frozen: string;
  let scratch: string;
  let bin: string;
  let made = 0;
  /** Criteria the catalogue gained since the frozen release, whose lines only the installed program prints. */
  let addedCriteria: RegExp | null = null;

  beforeAll(async () => {
    suite = await startSuite();
    const installed = await installInto(suite, "planning-skills");
    expectSpawnExit(installed.ran, 0, "installing the harness");
    program = installed.record().harness.path;
    recordFile = installed.recordFile;
    const { records, problems } = loadReleases(PARITY);
    expect(problems).toEqual([]);
    const last = records.at(-1);
    if (last === undefined) throw new Error("no release was captured");
    record = last;
    scratch = realpathSync.native(
      mkdtempSync(join(tmpdir(), "jig-planning-skills-")),
    );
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
    const before = criteriaIds(join(frozen, "plugin"));
    const added = [...criteriaIds(join(ROOT, "plugin"))].filter(
      (id) => !before.has(id),
    );
    if (added.length > 0)
      addedCriteria = new RegExp(
        `^.*\\b(?:${added.map(escapeRegExp).join("|")})\\b.*\\n?`,
        "gm",
      );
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
    mkdirSync(root, { recursive: true, mode: 0o700 });
    mkdirSync(join(root, "home"), { recursive: true, mode: 0o700 });
    mkdirSync(repo);
    const record = join(root, "home", ".jig", "harness", basename(recordFile));
    mkdirSync(dirname(record), { recursive: true, mode: 0o700 });
    copyFileSync(recordFile, record);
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

  /** The invocation a skill's text ships to consumers: the plugin's launcher, with its trusted startup and its `-- skill` arguments. */
  const launchedArgs = (skill: string, script: string, args: string[]) => [
    "--no-env-file",
    `--config=${join(suite.pluginRoot, "runtime", "bunfig.toml")}`,
    join(suite.pluginRoot, "runtime", "standalone-harness.ts"),
    "--",
    "skill",
    skill,
    script,
    ...args,
  ];
  const launchedRun: Runner = (m, [skill, script, ...args], input) =>
    runProgram(process.execPath, launchedArgs(skill, script, args), {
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
        join(
          frozen,
          "plugin",
          "skills",
          skill,
          "scripts",
          entry(skill, script),
        ),
        ...args,
      ],
      {
        cwd: m.repo,
        env: m.env,
        ...(input === undefined ? {} : { input }),
      },
    );

  /** The frozen skill's scripts a command line can start, by the name the harness has for each. */
  const entries = (skill: Skill): Map<string, string> => {
    const scripts = join(frozen, "plugin", "skills", skill, "scripts");
    return new Map(
      globSync("**/*.ts", { cwd: scripts })
        .filter((path) =>
          /import\.meta\.main|^runMain\(/m.test(
            readFileSync(join(scripts, path), "utf8"),
          ),
        )
        .sort()
        .map((path) => [basename(path, ".ts"), path]),
    );
  };

  const entry = (skill: Skill, script: string): string => {
    const path = entries(skill).get(script);
    if (path === undefined) throw new Error(`${skill} had no ${script}`);
    return path;
  };

  /** A file of the frozen plugin, named as the harness names what it holds: from the plugin. */
  const withoutPlugin = (text: string): string =>
    text.split(`${join(frozen, "plugin")}/`).join("");

  /** Both programs' answers to the same work, without what names the run. */
  async function both(
    work: (run: Runner) => Promise<{ m: Machine; ran: Ran[] }>,
    runs: { before?: Runner; after?: Runner } = {},
  ) {
    const told = async (run: Runner) => {
      const { m, ran } = await work(run);
      const own = (text: string): string =>
        addedCriteria === null ? text : text.replace(addedCriteria, "");
      return ran.map((r) => ({
        exitCode: r.exitCode,
        stdout: normalise(own(withoutPlugin(r.stdout)), m.root),
        stderr: normalise(own(withoutPlugin(r.stderr)), m.root),
      }));
    };
    return {
      before: await told(runs.before ?? frozenRun),
      after: await told(runs.after ?? installedRun),
    };
  }

  test("a script started through the plugin's launcher reads as it did", async () => {
    const { before, after } = await both(
      async (run) => {
        const m = machine(CONFIG, {
          "label-taxonomy.yaml": TAXONOMY,
          "README.md": "# App\n",
        });
        return {
          m,
          ran: [
            await run(m, ["file-issue", "check-label-taxonomy"]),
            await run(m, [
              "file-issue",
              "validate-labels",
              "bug",
              "small",
              "app",
            ]),
            await run(m, ["docs", "check-descarring-scars"]),
          ],
        };
      },
      { after: launchedRun },
    );
    expect(after).toEqual(before);
  });

  test("filing uses the guarded tracker entry point named by the shipped skill", async () => {
    const m = machine(CONFIG);
    const text = readFileSync(
      join(ROOT, "plugin/skills/file-issue/SKILL.md"),
      "utf8",
    );
    expect(text).toContain("-- skill do-item tracker create --input");
    expect(text).not.toContain("../do-item/scripts/tracker.ts");
    const ran = await runProgram(
      process.execPath,
      launchedArgs("do-item", "tracker", ["labels"]),
      {
        cwd: m.repo,
        env: m.env,
      },
    );
    expectSpawnExit(ran, 0, "the filing tracker");
  });

  for (const skill of SKILLS) {
    test(`${skill} reads as it did: the same description and arguments`, () => {
      const want = record.workflows.find((w) => w.id === `skill:${skill}`);
      if (want === undefined) throw new Error(`${record.tag} has no ${skill}`);
      const now = observeSkill(join(ROOT, "plugin"), skill, (t) => t);
      if (skill === REDUCED.skill) {
        expect(now.arguments).toEqual(
          want.arguments.map((hint) => hint.replace(REDUCED.without, "")),
        );
      } else expect(now).toEqual(want);
    });

    test(`every script of ${skill} is in the harness and refuses an unknown argument as it did`, async () => {
      const scripts = [...entries(skill).keys()];
      expect(scripts.length).toBeGreaterThan(0);
      for (const script of scripts) {
        const { before, after } = await both(async (run) => {
          const m = machine("gates: {command: make check}\n");
          return { m, ran: [await run(m, [skill, script, UNKNOWN_ARGUMENT])] };
        });
        expect([script, ...after]).toEqual([
          script,
          ...before.map((r) => ({ ...r, stderr: withoutReduced(r.stderr) })),
        ]);
      }
    }, 240_000);
  }

  const CONFIG = `gates: {command: make check}
docs: {root: docs}
`;

  /** Runs `steps` in an equal repository with each program; both must give the same. */
  async function same(
    files: Record<string, string>,
    steps: readonly (readonly [Step, string?])[],
    config = CONFIG,
    frozenText: (text: string) => string = (text) => text,
  ) {
    const { before, after } = await both(async (run) => {
      const m = machine(config, files);
      const ran: Ran[] = [];
      for (const [step, input] of steps) ran.push(await run(m, step, input));
      ran.push(inRepo(m, "status", "--porcelain"), inRepo(m, "diff"));
      return { m, ran };
    });
    expect(after).toEqual(
      before.map((r) => ({ ...r, stdout: frozenText(r.stdout) })),
    );
    return after;
  }

  /** The audit criteria a plugin tree holds, as `<module file>/<id>`. */
  const criterionIds = (plugin: string): Set<string> =>
    new Set(
      globSync("skills/audit/criteria/*.yaml", { cwd: plugin }).flatMap(
        (file) =>
          [
            ...readFileSync(join(plugin, file), "utf8").matchAll(
              /^ {2}- id: (\S+)$/gm,
            ),
          ].map((m) => `${basename(file, ".yaml")}/${m[1]}`),
      ),
    );

  test("audit drafts a record, checks it and the configuration, with its criteria inside the program", async () => {
    const was = criterionIds(join(frozen, "plugin"));
    const added = [...criterionIds(join(ROOT, "plugin"))].filter(
      (id) => !was.has(id),
    ).length;
    const ran = await same(
      { "README.md": "# App\n" },
      [
        [
          [
            "audit",
            "score",
            "--draft",
            "../draft.yaml",
            "--profile",
            "team-standard",
            "--date",
            "2026-01-02",
          ],
        ],
        [["audit", "record", "summary", "../draft.yaml"]],
        [["audit", "record", "check", "../draft.yaml"]],
        [["audit", "config-fit", "--offline", "--json"]],
        [["audit", "scratch", "--directory", ".context/jig-audit"]],
      ],
      CONFIG,
      // A criterion added since the captured release is one more left not
      // examined in a repository holding only a README.
      (text) =>
        text.replace(
          /(\d+)( left not examined| criteria not examined)/g,
          (_, n: string, rest: string) => `${Number(n) + added}${rest}`,
        ),
    );
    expect(ran[0]?.stdout + String(ran[0]?.stderr)).toContain("draft.yaml");
    expect(ran[3]?.stdout).toContain("findings");
  });

  test("priorities reports the lane weights and checks the host's file", async () => {
    await same({}, [
      [["priorities", "priorities", "weights"]],
      [["priorities", "priorities", "validate", "--local"]],
    ]);
  });

  test("plan-epic lints a snapshot, starts a plan from it and proposes the changes", async () => {
    const ran = await same(
      { "snapshot.json": JSON.stringify(snapshot([child("#2"), child("#3")])) },
      [
        [["plan-epic", "plan-epic", "lint", "--snapshot", "snapshot.json"]],
        [
          [
            "plan-epic",
            "plan-epic",
            "init-plan",
            "--snapshot",
            "snapshot.json",
            "--out",
            "plan.json",
          ],
        ],
        [
          [
            "plan-epic",
            "plan-epic",
            "propose",
            "--snapshot",
            "snapshot.json",
            "--plan",
            "plan.json",
          ],
        ],
      ],
    );
    expect(ran[1]?.exitCode).toBe(0);
  });

  test("accept-epic refuses a verdict it does not know, before it reads anything", async () => {
    const ran = await same({}, [
      [
        [
          "accept-epic",
          "accept-epic",
          "post",
          "--epic",
          "#1",
          "--verdict",
          "MAYBE",
          "--report",
          "r",
          "--snapshot",
          "s",
        ],
      ],
    ]);
    expect(ran[0]?.exitCode).not.toBe(0);
  });

  test("file-issue checks a taxonomy and a label set, and says who confirms", async () => {
    const ran = await same({ "label-taxonomy.yaml": TAXONOMY }, [
      [["file-issue", "check-label-taxonomy"]],
      [["file-issue", "validate-labels", "bug", "small", "app"]],
      [["file-issue", "validate-labels", "bug", "feature"]],
      [["file-issue", "confirm-step"]],
    ]);
    expect(ran.slice(0, 3).map((r) => r.exitCode)).toEqual([0, 0, 3]);
  });

  test("work-batch says which issues may be batched", async () => {
    const ran = await same({}, [
      [["work-batch", "candidates", "--eligibility"], "[]"],
    ]);
    expect(ran[0]?.exitCode).toBe(0);
  });

  test("decide searches the precedents, lints a text and renders a sheet", async () => {
    const ran = await same(
      {
        "docs/adr/ADR-0001-use-sqlite.md":
          "---\nstatus: accepted\n---\n\n# ADR-0001: Use SQLite for local state\n\nEvery local record is in SQLite.\n",
        "decision.json": readFileSync(
          join(FIXTURES, "decide/fixtures/decision-sheet/pilot.json"),
          "utf8",
        ),
        "draft.md": "We should leverage this; it is seamless.\n",
      },
      [
        [
          [
            "decide",
            "resolve-precedent",
            "which store for local state, SQLite?",
          ],
        ],
        [["decide", "ste-lint", "draft.md"]],
        [
          [
            "decide",
            "decision-sheet",
            "trigger",
            "--facets",
            "technical,product",
            "--options",
            "4",
          ],
        ],
        [["decide", "decision-sheet", "render", "decision.json"]],
      ],
    );
    expect(ran[0]?.stdout).toContain("ADR-0001");
    expect(ran[1]?.stdout).toContain("seamless");
  });

  test("adr locates the decisions and checks their rules", async () => {
    const ran = await same(
      { "docs/adr/ADR-0001-one.md": "# ADR-0001: One\n" },
      [[["adr", "locate"]], [["adr", "validate-rules"]]],
    );
    expect(ran[0]?.stdout).toContain("docs/adr");
  });

  test("docs runs its gates in one pass, each of them a program of its own, and writes the index", async () => {
    const page = (title: string, body: string) =>
      `---\ntitle: ${title}\nstatus: approved\nlast_updated: 2026-01-02\n---\n\n# ${title}\n\n${body}\n`;
    const ran = await same(
      {
        "docs/.frontmatter-schema.yaml": readFileSync(
          join(FIXTURES, "docs/fixtures/frontmatter-check/schema.yaml"),
          "utf8",
        ),
        "docs/a.md": page("A", "As requested in review, this was changed."),
      },
      [
        [["docs", "docs", "--json"]],
        [["docs", "regenerate"]],
        [["docs", "generate-index", "--check"]],
        [["docs", "frontmatter-check"]],
        [["docs", "check-descarring-scars"]],
      ],
    );
    expect(ran[0]?.stdout).toContain("docs-report/v1");
  });

  test("explain validates and renders an explainer", async () => {
    const ran = await same(
      {
        // Without its figure, whose source the repository would hold.
        "explainer.json": readFileSync(
          join(
            FIXTURES,
            "explain/fixtures/explainer-sheet/order-checkout.json",
          ),
          "utf8",
        ).replace(/"figures": \[[^\]]*\],/, ""),
      },
      [
        [["explain", "explainer-sheet", "validate", "explainer.json"]],
        [["explain", "explainer-sheet", "render", "explainer.json"]],
      ],
    );
    expect(ran[1]?.exitCode).toBe(0);
  });

  test("code-stats measures a repository and writes its report", async () => {
    const ran = await same(
      { "src/a.ts": "export const a = 1;\n", "src/a.test.ts": "a;\n" },
      [
        [["code-stats", "code-stats", "--json"]],
        [["code-stats", "code-stats", "--explain", "src/a.ts"]],
        [["code-stats", "code-stats", "--html", "stats.html"]],
      ],
    );
    expect(ran.slice(0, 3).map((r) => r.exitCode)).toEqual([0, 0, 0]);
  });

  test("descar orders a corpus and lists the lines that read like history", async () => {
    const ran = await same(
      {
        "docs/a.md":
          "# A\n\nPreviously this was B. It was changed after review.\n",
      },
      [
        [["descar", "corpus-order", "--docs-dir", "docs"]],
        [["descar", "reading-list", "docs/a.md"]],
      ],
    );
    expect(ran[1]?.stdout).toContain("docs/a.md");
  });

  test("design-brief-builder saves the facts a command prints", async () => {
    const ran = await same({ "facts.json": '{"orders":[{"id":1}]}' }, [
      [
        [
          "design-brief-builder",
          "handback",
          "facts",
          '["git","show","HEAD:facts.json"]',
          "facts.md",
        ],
      ],
    ]);
    expect(ran[0]?.exitCode).toBe(0);
  });

  test("red-team plans a review with the personas inside the program", async () => {
    const ran = await same(
      {
        "docs/requirements.md": "# Requirements\n\nThe total must be right.\n",
      },
      [
        [
          [
            "red-team",
            "red-team",
            "plan",
            "docs/requirements.md",
            "--kind",
            "requirements",
            "--out",
            "review",
          ],
        ],
      ],
    );
    expect(ran[0]?.exitCode).toBe(0);
  });

  test("jig drafts a bug report", async () => {
    await same({ "what.txt": "It parked.\n" }, [
      [
        [
          "jig",
          "report-bug",
          "draft",
          "--skill",
          "drive-pr",
          "--symptom",
          "it parks",
          "--what",
          "what.txt",
          "--expected",
          "it converges",
          "--channel",
          "stable",
          "--tool",
          "a tool",
        ],
      ],
    ]);
  });

  test("orchestrate keeps a notebook", async () => {
    const ran = await same({}, [
      [["orchestrate", "notebook", "open", "Release cadence"]],
      [["orchestrate", "notebook", "journal", "release-cadence"], "Started.\n"],
      [
        ["orchestrate", "notebook", "state", "release-cadence"],
        "# No sections\n",
      ],
      [["orchestrate", "notebook", "list"]],
    ]);
    expect(ran.slice(0, 4).map((r) => r.exitCode)).toEqual([0, 0, 3, 0]);
  });

  test("the audit reads the skills and lenses a configuration names from the installed plugin", async () => {
    const skill = "skills/fix-ci/SKILL.md";
    cpSync(join(ROOT, "plugin", skill), join(suite.pluginRoot, skill));
    const m = machine(`gates: {command: make check}
ci: {repair_skill: "jig:fix-ci"}
review: {lenses: {off: [jig.swallowed-failure]}}
do_item: {guidance: [{labels: [a], skills: ["jig:no-such-skill"]}]}
`);
    const report = async (
      env: Record<string, string>,
      args: readonly string[] = [
        "skill",
        "audit",
        "config-fit",
        "--offline",
        "--json",
      ],
    ) => {
      const ran = await runProgram(program, args, {
        cwd: m.repo,
        env: { ...m.env, ...env },
      });
      const { findings } = JSON.parse(ran.stdout) as {
        findings: { id: string; severity: string }[];
      };
      return {
        code: ran.exitCode,
        ids: findings
          .filter(({ id }) => /jig[:.]|rejected/.test(id))
          .map(({ id, severity }) => `${severity} ${id}`)
          .sort(),
        errors: findings
          .filter(({ severity }) => severity === "error")
          .map(({ id }) => id)
          .sort(),
      };
    };
    expect(await report({})).toEqual({
      code: 1,
      ids: ["error derivation:do_item.guidance.skills:jig:no-such-skill"],
      errors: [
        "derivation:do_item.guidance.skills:jig:no-such-skill",
        "derivation:gates.command",
      ],
    });
    const unchecked = [
      "info unchecked:ci.repair_skill:jig:fix-ci",
      "info unchecked:do_item.guidance.skills:jig:no-such-skill",
      "info unchecked:review.lenses:jig.swallowed-failure",
    ];
    // Without a record, or with one whose plugin is gone, nothing says where the plugin is, so nothing is judged.
    expect(await report({ JIG_HOME: join(m.root, "none") })).toEqual({
      code: 1,
      ids: unchecked,
      errors: ["derivation:gates.command"],
    });
    const own = join(m.root, "home", ".jig", "harness", basename(recordFile));
    const record = readFileSync(own, "utf8");
    writeFileSync(
      own,
      record.replaceAll(suite.pluginRoot, join(m.root, "gone")),
    );
    expect(await report({})).toEqual({
      code: 1,
      ids: unchecked,
      errors: ["derivation:gates.command"],
    });
  });

  test("resolves the plugin whose launcher ran the invocation, though the record's first copy is gone", async () => {
    const m = machine(`gates: {command: make check}
ci: {repair_skill: "jig:nope"}
`);
    const own = join(m.root, "home", ".jig", "harness", basename(recordFile));
    const record = JSON.parse(readFileSync(own, "utf8")) as {
      tools: Record<string, unknown>[];
    };
    const [first] = record.tools;
    record.tools = [
      { ...(first ?? {}), id: "codex", pluginRoot: join(m.root, "gone") },
      ...(first === undefined ? [] : [first]),
    ];
    writeFileSync(own, JSON.stringify(record));
    const check = async (exe: string, args: readonly string[]) => {
      const ran = await runProgram(exe, args, { cwd: m.repo, env: m.env });
      expectSpawnExit(ran, 1, "audit config-fit");
      const { findings } = JSON.parse(ran.stdout) as {
        findings: { id: string; severity: string }[];
      };
      return {
        code: ran.exitCode,
        finding: findings.find(({ id }) => id.includes("ci.repair_skill")),
      };
    };
    const launcher = await check(
      process.execPath,
      launchedArgs("audit", "config-fit", ["--offline", "--json"]),
    );
    expect(launcher.finding).toMatchObject({
      id: "derivation:ci.repair_skill:jig:nope",
      severity: "error",
    });
    const direct = await check(program, [
      "skill",
      "audit",
      "config-fit",
      "--offline",
      "--json",
    ]);
    expect(direct.finding).toMatchObject({
      id: "derivation:ci.repair_skill:jig:nope",
      severity: "error",
    });
  });

  test("rejects audit data that differs from the invoking plugin", async () => {
    const m = machine(CONFIG);
    const schema = join(suite.pluginRoot, "skills/audit/config-schema.yaml");
    const previous = readFileSync(schema, "utf8");
    try {
      writeFileSync(
        schema,
        `${previous}\n# Changed after the harness was built\n`,
      );
      const ran = await launchedRun(m, [
        "audit",
        "config-fit",
        "--offline",
        "--json",
      ]);
      expectSpawnExit(ran, 4, "incompatible audit data");
      expect(ran.stderr).toContain("audit data differs");
    } finally {
      writeFileSync(schema, previous);
    }
  });

  test("rejects a criteria file absent from the harness build", async () => {
    const m = machine(CONFIG);
    const extra = join(suite.pluginRoot, "skills/audit/criteria/M99-new.yaml");
    writeFileSync(extra, "{}\n");
    try {
      const ran = await launchedRun(m, [
        "audit",
        "config-fit",
        "--offline",
        "--json",
      ]);
      expectSpawnExit(ran, 4, "incompatible criteria inventory");
      expect(ran.stderr).toContain("criteria files differ");
    } finally {
      rmSync(extra);
    }
  });

  test("shipped launchers isolate Bun startup from the consumer checkout", () => {
    const paths = SKILLS.flatMap((skill) =>
      globSync("**/*.md", { cwd: join(ROOT, "plugin", "skills", skill) }).map(
        (file) => join(skill, file),
      ),
    );
    const missingOptions = paths.filter((path) =>
      /\bbun\s+"[^"\n]+\/runtime\/standalone-harness\.ts"/u.test(
        readFileSync(join(ROOT, "plugin/skills", path), "utf8"),
      ),
    );
    expect(missingOptions).toEqual([]);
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
