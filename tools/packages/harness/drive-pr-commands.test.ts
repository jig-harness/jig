// Scope: drive-pr's scripts run from the compiled harness, installed outside
// this checkout, as they ran at the last captured release: every script is
// there and refuses as it did, a drive's local work gives the same result in
// an equal repository, the skill itself reads the same, and the plugin holds
// no script of it.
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
import { DRIVE_PR } from "../../../packages/harness/src/skills/drive-pr/lib/table.ts";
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

/** The entries of the table that are no script of the release: parts of shared modules a drive starts as a process. */
const INTERNAL = ["orca-tabs", "pass-guard"];

/** The scripts that came after the captured release, and the one that went before the harness held any. */
const SINCE = ["drive-local", "growth-replay", "round-task", "time-left"];
const RETIRED = ["refresh-base-merge"];

/** What the captured release says otherwise, by script: its answer as it reads now. */
const DIFFERENCES: Readonly<Record<string, (told: Told) => Told>> = {
  // The arm gained targeted checks, detached launch and local-loop selection.
  "arm-drive": (told) => ({
    ...told,
    stderr: told.stderr
      .replace(
        "[--past-ceiling]",
        "[--past-ceiling] [--targeted-checks | --no-targeted-checks]",
      )
      .replace("[--pass-model M]", "[--detach] [--local] [--pass-model M]"),
  }),
  // The report of finished drives went with the dispatcher, and --clear-lock was added.
  drives: (told) => ({
    ...told,
    stderr: told.stderr
      .replace(" | [--report [--since <time>] [--json]]", "")
      .replace(
        " | [--doctor [--json]]",
        " | [--clear-lock <PR>] | [--doctor [--json]]",
      ),
  }),
  // The release ended a usage error with an uncaught exception.
  "recover-ledger": (told) => ({
    ...told,
    exitCode: 2,
    stderr: `${told.stderr.split("\n")[0]}\n`,
  }),
};

interface Told {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A person's home and repository, each run's own. */
interface Machine {
  readonly root: string;
  readonly repo: string;
  readonly env: Record<string, string>;
}
type Step = readonly [script: string, ...args: string[]];
type Runner = (m: Machine, step: Step, input?: string) => Promise<Ran>;

/** What differs between two runs of the same work: where it ran, when, and how the script was named. */
const normalise = (text: string, root: string): string =>
  text
    .split(root)
    .join("<root>")
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>")
    .replace(/\b\d{13}\b/g, "<ms>")
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
      "<id>",
    )
    .replace(/"m-[0-9a-f]{16}"/g, '"m-<id>"')
    .replace(/\b(wt-|drive-pr\/)[0-9a-f]{16}\b/g, "$1<place>")
    .replace(/\bpid("?:?) ?\d+/g, "pid$1 <pid>");

test("every entry of the table loads", async () => {
  for (const [name, load] of Object.entries(DRIVE_PR))
    expect([name, typeof (await load())]).toEqual([name, "function"]);
});

test("the drive-pr skill starts the launcher from its skill directory", () => {
  const skill = readFileSync(
    join(ROOT, "plugin/skills/drive-pr/SKILL.md"),
    "utf8",
  );
  const launchers = Array.from(
    skill.matchAll(/"([^"\n]+\/standalone-harness\.ts)"/g),
  );
  expect(launchers.length).toBeGreaterThan(0);
  for (const [, path] of launchers)
    expect(path).toMatch(
      /^\$\{CLAUDE_SKILL_DIR\}\/\.\.\/\.\.\/runtime\/standalone-harness\.ts$/,
    );
});

test("the plugin holds no script of drive-pr", () => {
  const shipped = git(ROOT, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    "plugin/skills/drive-pr",
  ])
    .split("\0")
    .filter(
      (path) => path !== "" && isShipped(path) && existsSync(join(ROOT, path)),
    );
  expect(shipped).toContain("plugin/skills/drive-pr/SKILL.md");
  expect(shipped.filter((path) => !/\.(?:md|ya?ml|json)$/.test(path))).toEqual(
    [],
  );
});

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the frozen release and the fixtures are POSIX",
  ),
)("drive-pr in the installed harness", () => {
  let suite: Suite;
  let program: string;
  let record: ReleaseRecord;
  let frozen: string;
  let scratch: string;
  let bin: string;
  let made = 0;

  beforeAll(async () => {
    suite = await startSuite();
    const installed = await installInto(suite, "drive-pr-commands");
    expectSpawnExit(installed.ran, 0, "installing the harness");
    program = installed.record().harness.path;
    const { records, problems } = loadReleases(PARITY);
    expect(problems).toEqual([]);
    const last = records.at(-1);
    if (last === undefined) throw new Error("no release was captured");
    record = last;
    scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-drive-")));
    bin = join(scratch, "bin");
    mkdirSync(bin);
    symlinkSync(GIT, join(bin, "git"));
    for (const name of ["sh", "ps"])
      symlinkSync(Bun.which(name) ?? `/bin/${name}`, join(bin, name));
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

  function inRepo(m: Machine, ...args: string[]): void {
    const child = Bun.spawnSync([GIT, ...args], {
      cwd: m.repo,
      env: m.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(child, 0, `git ${args.join(" ")}`);
  }

  /** An equal repository for each run: the same files and the same commits. */
  function machine(files: Record<string, string> = {}): Machine {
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
        // The session every step of one drive belongs to: this test's own process.
        DRIVE_PR_SESSION: String(process.pid),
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
    commit(m, {
      ".config/jig.yaml": "gates: {command: make check}\n",
      ".gitignore": ".context/\n",
      ...files,
    });
    return m;
  }

  function commit(m: Machine, files: Record<string, string>): void {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(m.repo, path)), { recursive: true });
      writeFileSync(join(m.repo, path), text);
    }
    inRepo(m, "add", "-A");
    inRepo(m, "commit", "-q", "-m", "change");
  }

  const at = (m: Machine, input?: string) => ({
    cwd: m.repo,
    env: m.env,
    ...(input === undefined ? {} : { input }),
  });
  const installedRun: Runner = (m, [script, ...args], input) =>
    runProgram(program, ["skill", "drive-pr", script, ...args], at(m, input));
  const scripts = (): string =>
    join(frozen, "plugin", "skills", "drive-pr", "scripts");
  const frozenRun: Runner = (m, [script, ...args], input) =>
    runProgram(
      process.execPath,
      [
        "--no-env-file",
        `--config=${join(frozen, "plugin", "runtime", "bunfig.toml")}`,
        join(scripts(), `${script}.ts`),
        ...args,
      ],
      at(m, input),
    );

  /** How each side names a script of its own in a command it prints. */
  const commands = (text: string): string =>
    text
      .replaceAll(new RegExp(`${scripts()}/([a-z-]+)\\.ts`, "g"), "drive-pr $1")
      .replaceAll(`${program} skill drive-pr `, "bun drive-pr ");

  /** Both programs' answers to the same work, without what names the run. */
  async function both(
    work: (run: Runner) => Promise<{ m: Machine; ran: Ran[] }>,
  ) {
    const told = async (run: Runner) => {
      const { m, ran } = await work(run);
      return ran.map((r) => ({
        exitCode: r.exitCode,
        stdout: normalise(commands(r.stdout), m.root),
        stderr: normalise(commands(r.stderr), m.root),
      }));
    };
    return { before: await told(frozenRun), after: await told(installedRun) };
  }

  test("the skill reads as it did: the same description and arguments", () => {
    const want = record.workflows.find((w) => w.id === "skill:drive-pr");
    if (want === undefined) throw new Error(`${record.tag} has no drive-pr`);
    expect(observeSkill(join(ROOT, "plugin"), "drive-pr", (t) => t)).toEqual(
      want,
    );
  });

  test("every script is in the harness and refuses an unknown argument as it did", async () => {
    const names = readdirSync(scripts())
      .filter((name) => /^[a-z-]+\.ts$/.test(name))
      .map((name) => name.slice(0, -".ts".length))
      .filter((name) => !RETIRED.includes(name))
      .sort();
    expect(
      Object.keys(DRIVE_PR)
        .filter((name) => ![...INTERNAL, ...SINCE].includes(name))
        .sort(),
    ).toEqual(names);
    const differing: unknown[] = [];
    for (const script of names) {
      const { before, after } = await both(async (run) => {
        const m = machine();
        return { m, ran: [await run(m, [script, UNKNOWN_ARGUMENT])] };
      });
      const wanted = before.map(DIFFERENCES[script] ?? ((told) => told));
      if (JSON.stringify(after) !== JSON.stringify(wanted))
        differing.push({ script, wanted, after });
    }
    expect(differing).toEqual([]);
  }, 600_000);

  test("a drive's local work leaves the same state, mailbox, records and listings", async () => {
    const { before, after } = await both(async (run) => {
      const m = machine({ "api/a.ts": "export {};\n" });
      const head = "a".repeat(40);
      const steps: [Step, string?][] = [
        [["drive-state", "bump-round", "42", "--head", head]],
        [["drive-state", "phase", "42", "--set", "triage"]],
        [["drive-state", "get", "42"]],
        [["drive-state", "lease", "42", "--all"]],
        [
          [
            "mailbox",
            "send",
            "42",
            "--from",
            "t",
            "--kind",
            "note",
            "--body",
            "look again",
          ],
        ],
        [
          [
            "mailbox",
            "send",
            "42",
            "--from",
            "t",
            "--kind",
            "directive",
            "--command",
            "stop",
          ],
        ],
        [["mailbox", "check", "42"]],
        [["mailbox", "gate-state", "42"]],
        [["drives", "--json"]],
        [["drives", "--doctor", "--json"]],
        [["commit-prefix", "--json"]],
        [
          [
            "foreground-wait",
            "launch",
            "--",
            "sh",
            "-c",
            "echo worked; exit 3",
          ],
        ],
        [["foreground-wait", "wait"]],
        [["drive-state", "clear-lease", "42"]],
        [["drive-state", "lease", "42", "--all"]],
      ];
      const ran: Ran[] = [];
      for (const [step, input] of steps) {
        const result = await run(m, step, input);
        if (step[0] === "foreground-wait" && step[1] === "wait") {
          // A transiently unreadable process snapshot can send the finished
          // command through cleanup before its exit is reported.
          const notice =
            "foreground-wait: the command exited with descendants still running; terminated them";
          const stdout = result.stdout.replace(
            `\n${notice}; terminating the command tree\n${notice}\n`,
            "\n",
          );
          expect(stdout).toBe("worked\ncommand-exit: 3\n");
          ran.push({ ...result, stdout });
        } else {
          ran.push(result);
        }
      }
      return { m, ran };
    });
    expect(after).toEqual(before);
    expect(after.map((r) => r.exitCode)).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 30, 0, 0,
    ]);
  }, 300_000);

  test("the time left is printed with no repository on hand", async () => {
    const m = machine();
    // One second after the epoch: long past, whatever the clock reads.
    const ran = await installedRun({ ...m, repo: m.root }, [
      "time-left",
      "1000",
    ]);
    expectSpawnExit(ran, 0);
    expect(Number(ran.stdout)).toBeLessThan(0);
    const unusable = await installedRun(m, ["time-left", "tomorrow"]);
    expectSpawnExit(unusable, 2);
  });

  test("a script started in another directory works there", async () => {
    const m = machine();
    const ran = await runProgram(
      program,
      ["skill", "--cwd", m.repo, "drive-pr", "mailbox", "check", "42"],
      { cwd: m.root, env: m.env },
    );
    expectSpawnExit(ran, 0);
  });
});
