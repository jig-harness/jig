// Scope: `jig gc` and `jig budget` run from the compiled harness, installed
// outside this checkout, as they ran at the last captured release: the same
// help and refusals, the same behaviour on a disposable machine, and nothing
// of either command left in the plugin. `jig gc install` schedules the
// installed harness.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  recordedProgram,
  runningHere,
} from "../../../packages/harness/src/installed.ts";
import { recordPath } from "../../../packages/harness/src/record.ts";
import { git, isShipped } from "../../plugin/artifact.ts";
import {
  loadReleases,
  type ReleaseRecord,
} from "../../design/hub-parity/baseline.ts";
import { UNKNOWN_ARGUMENT } from "../../design/hub-parity/release.ts";
import {
  type Home,
  installInto,
  type Ran,
  runProgram,
  type Suite,
  startSuite,
} from "./suite.ts";

const ROOT = resolve(import.meta.dir, "..", "..", "..");
const PARITY = join(ROOT, "design", "hub-parity");

/** The environment of a shell, without what changes how Bun starts. */
const shellEnv = (extra: Record<string, string>): Record<string, string> => ({
  ...(Object.fromEntries(
    Object.entries(process.env).filter(
      ([name, value]) =>
        value !== undefined &&
        !name.startsWith("BUN_") &&
        name !== "NODE_OPTIONS" &&
        name !== "JIG_HOME" &&
        !name.startsWith("JIG_"),
    ),
  ) as Record<string, string>),
  ...extra,
});

/** The texts a captured workflow printed, by command and kind. */
function captured(record: ReleaseRecord, id: string) {
  const workflow = record.workflows.find((w) => w.id === id);
  if (workflow === undefined)
    throw new Error(`${record.tag} captured no ${id}`);
  return workflow;
}

/**
 * What the gc help and refusal lose at the dispatcher's state retention:
 * the kind `dispatch-state` and the words that describe it.
 */
const GC_DIFFERENCES: readonly (readonly [string, string])[] = [
  [
    "old receipts, idle Orca run tabs and the dispatcher's state past its retention (the repository's kinds, the machine's Orca kind, which the user's gc.orca.command enables, and its dispatch-state kind), with",
    "old receipts, and idle Orca run tabs (the repository's kinds and the machine's Orca kind, which the user's gc.orca.command enables), with",
  ],
  ["orca-terminals, dispatch-state)", "orca-terminals)"],
  [
    `  "kinds": [
    {
      "name": "dispatch-state",
      "declaration": "machine (dispatch state retention)",
      "status": "run"
    }
  ],`,
    `  "kinds": [],`,
  ],
];

/** The captured text as it reads now: each declared difference applied, and each one that applies named. */
const withDifferences = (text: string, id: string): string =>
  id === "gc"
    ? GC_DIFFERENCES.reduce((out, [from, to]) => out.split(from).join(to), text)
    : text;

const normalise = (text: string, ...roots: string[]): string => {
  let out = text;
  for (const root of roots) out = out.split(root).join("<root>");
  return out
    .replace(/\d{4}-\d\d-\d\dT[\d:.-]+Z-\d+-[0-9a-f-]{36}/g, "<run>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "<time>")
    .replace(/\d{4}-\d\d-\d\d/g, "<day>")
    .replace(/"pid": \d+/g, '"pid": <pid>');
};

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the frozen release and the fixtures are POSIX",
  ),
)("jig gc and jig budget in the installed harness", () => {
  let suite: Suite;
  let installed: Home & { readonly ran: Ran };
  let program: string;
  let record: ReleaseRecord;
  let frozen: string;
  let scratch: string;

  beforeAll(async () => {
    suite = await startSuite();
    installed = await installInto(suite, "host-commands");
    expectSpawnExit(installed.ran, 0, "installing the harness");
    program = installed.record().harness.path;
    const { records, problems } = loadReleases(PARITY);
    expect(problems).toEqual([]);
    const last = records.at(-1);
    if (last === undefined) throw new Error("no release was captured");
    record = last;
    scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-host-")));
    frozen = join(scratch, "frozen");
    mkdirSync(frozen);
    const commit = git(ROOT, [
      "rev-parse",
      "--verify",
      `${record.tag}^{commit}`,
    ]).trim();
    expect(commit).toBe(record.commit);
    const archive = Bun.spawnSync(
      [
        "sh",
        "-c",
        `git archive ${commit} plugin | tar -x -C "$1"`,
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

  /** A private machine: a home, its Jig home and a repository to collect in. */
  function machine(name: string) {
    const root = join(scratch, name);
    const home = join(root, "home");
    const repo = join(root, "repo");
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const run = (args: string[]) =>
      Bun.spawnSync(["git", ...args], {
        cwd: repo,
        stdout: "pipe",
        stderr: "pipe",
      });
    expectSpawnExit(run(["init", "-q", "-b", "main"]), 0);
    mkdirSync(join(repo, ".config"));
    writeFileSync(
      join(repo, ".config", "jig.yaml"),
      "gc: {kinds: [tool-state]}\n",
    );
    expectSpawnExit(run(["add", ".config/jig.yaml"]), 0);
    expectSpawnExit(
      run([
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@e",
        "commit",
        "-q",
        "-m",
        "x",
      ]),
      0,
    );
    expectSpawnExit(run(["remote", "add", "origin", repo]), 0);
    expectSpawnExit(run(["update-ref", "refs/remotes/origin/main", "HEAD"]), 0);
    expectSpawnExit(
      run([
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
      ]),
      0,
    );
    const env = shellEnv({ HOME: home, JIG_HOME: join(home, ".jig") });
    return { root, home, repo, env };
  }

  const ran = (child: ReturnType<typeof Bun.spawnSync>): Ran => ({
    exitCode: child.exitCode ?? -1,
    stdout: child.stdout?.toString() ?? "",
    stderr: child.stderr?.toString() ?? "",
  });

  const installedRun = (
    m: ReturnType<typeof machine>,
    args: string[],
  ): Promise<Ran> => runProgram(program, args, { cwd: m.repo, env: m.env });

  const frozenRun = (m: ReturnType<typeof machine>, args: string[]): Ran =>
    ran(
      Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          `--config=${join(frozen, "plugin", "gc", "bunfig.toml")}`,
          join(frozen, "plugin", "jig.ts"),
          ...args,
        ],
        {
          cwd: m.repo,
          env: m.env,
          stdout: "pipe",
          stderr: "pipe",
          timeout: 120_000,
        },
      ),
    );

  describe("help and refusals equal the captured record", () => {
    for (const id of ["budget", "gc"]) {
      test(`jig ${id} --help and an unknown argument`, async () => {
        const m = machine(`text-${id}`);
        const want = captured(record, `cli:${id}`);
        const help = await installedRun(m, [id, "--help"]);
        expectSpawnExit(help, want.result.exit as number);
        const refusal = await installedRun(m, [id, UNKNOWN_ARGUMENT]);
        expectSpawnExit(refusal, want.refusal?.exit as number);
        const expected = [want.result.output, want.refusal?.output ?? ""];
        const actual = [help.stdout, refusal.stderr || refusal.stdout];
        const changes = id === "gc" ? GC_DIFFERENCES : [];
        for (const [at, text] of expected.entries()) {
          let wanted = text;
          for (const [from, to] of changes)
            wanted = wanted.split(from).join(to);
          expect(actual[at]).toBe(wanted);
        }
      });
    }
  });

  describe("behaviour on a disposable machine matches the captured release", () => {
    const cases: {
      name: string;
      args: (m: ReturnType<typeof machine>) => string[];
      seed?: (m: ReturnType<typeof machine>) => void;
    }[] = [
      { name: "gc --json", args: () => ["gc", "--json"] },
      {
        name: "gc --repo --kind scratch --json",
        args: (m) => ["gc", "--repo", m.repo, "--kind", "scratch", "--json"],
      },
      {
        name: "gc --collect on the repository",
        args: (m) => ["gc", "--collect", "--repo", m.repo, "--json"],
      },
      { name: "budget", args: () => ["budget"] },
      {
        name: "budget --json --hours 2 with a ledger",
        args: () => ["budget", "--json", "--hours", "2"],
        seed: seedLedger,
      },
      {
        name: "budget with an invalid --hours",
        args: () => ["budget", "--hours", "0"],
      },
    ];
    for (const item of cases)
      test(item.name, async () => {
        const old = machine(`old-${item.name.replace(/\W+/g, "-")}`);
        const now = machine(`new-${item.name.replace(/\W+/g, "-")}`);
        item.seed?.(old);
        item.seed?.(now);
        const before = frozenRun(old, item.args(old));
        const after = await installedRun(now, item.args(now));
        expectSpawnExit(after, before.exitCode);
        expect(normalise(after.stdout, now.root)).toBe(
          normalise(
            withDifferences(before.stdout, item.name.split(" ")[0] ?? ""),
            old.root,
          ),
        );
        expect(normalise(after.stderr, now.root)).toBe(
          normalise(before.stderr, old.root),
        );
      });

    test("gc receipts lists the receipts the earlier runs wrote", async () => {
      const old = machine("old-receipts");
      const now = machine("new-receipts");
      frozenRun(old, ["gc", "--json"]);
      await installedRun(now, ["gc", "--json"]);
      const before = frozenRun(old, ["gc", "receipts"]);
      const after = await installedRun(now, ["gc", "receipts"]);
      expectSpawnExit(after, before.exitCode);
      expect(normalise(after.stdout, now.root)).toBe(
        normalise(before.stdout, old.root),
      );
    });
  });

  test("the plugin holds no gc or budget component", () => {
    const shipped = git(ROOT, ["ls-files", "-z", "--", "plugin"])
      .split("\0")
      .filter((path) => path !== "" && isShipped(path));
    // The startup file is no component: launcher copies on machines name it.
    expect(shipped.filter((p) => /^plugin\/(gc|budget)\//.test(p))).toEqual([
      "plugin/gc/bunfig.toml",
    ]);
    const m = machine("plugin-refuses");
    const result = ran(
      Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          `--config=${join(ROOT, "plugin", "runtime", "bunfig.toml")}`,
          join(ROOT, "plugin", "jig.ts"),
          "gc",
        ],
        { cwd: m.repo, env: m.env, stdout: "pipe", stderr: "pipe" },
      ),
    );
    expectSpawnExit(result, 2);
    expect(result.stderr + result.stdout).toContain(
      "Unexpected option or subcommand: `gc`",
    );
  });

  test("an installer that is not the recorded program still finds the program recorded", () => {
    // An upgrade runs the old harness to record the new one.
    const at = {
      recordPath: recordPath(join(installed.home, ".jig")),
      caller: { cwd: ROOT, uid: process.getuid?.() },
      running: runningHere(),
    };
    expect(recordedProgram(at)).toBe(program);
    expect(
      recordedProgram({ ...at, recordPath: `${at.recordPath}.none` }),
    ).toBe(undefined);
  });

  // macOS schedules with launchd, which this fixture does not stub.
  test.skipIf(process.platform !== "linux")(
    "jig gc install --yes schedules the installed harness and nothing of the plugin",
    async () => {
      const m = machine("install");
      const bin = join(m.root, "bin");
      mkdirSync(bin);
      const calls = join(m.root, "calls.log");
      writeFileSync(
        join(bin, "systemctl"),
        `#!/bin/sh
echo "$@" >> '${calls}'
marker='${join(m.root, "enabled")}'
case "$2" in
  show)
    if [ -f "$marker" ]; then printf 'LoadState=loaded\\nUnitFileState=enabled\\nActiveState=active\\n'
    else printf 'LoadState=not-found\\nUnitFileState=\\nActiveState=inactive\\n'; fi ;;
  enable) : > "$marker" ;;
  disable) rm -f "$marker" ;;
esac
exit 0
`,
      );
      chmodSync(join(bin, "systemctl"), 0o755);
      // The installed set holds the record the install above wrote.
      const env = {
        ...m.env,
        HOME: installed.home,
        JIG_HOME: join(installed.home, ".jig"),
        PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
      };
      const result = await runProgram(
        program,
        ["gc", "install", "--yes", "--repo", m.repo],
        {
          cwd: m.repo,
          env,
        },
      );
      expectSpawnExit(
        {
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        },
        0,
      );
      const units = join(installed.home, ".config", "systemd", "user");
      const service = readFileSync(join(units, "jig-gc.service"), "utf8");
      expect(service).toContain(`ExecStart="${program}" "gc" "--scheduled"`);
      expect(service).not.toContain(suite.pluginRoot);
      expect(service).not.toContain("launcher");
      expect(service).not.toContain(ROOT);
      expect(readdirSync(units).sort()).toEqual([
        "jig-gc.service",
        "jig-gc.timer",
      ]);
    },
  );
});

/** A ledger with calls in two hours, at the place the command reads. */
function seedLedger(m: { env: Record<string, string> }): void {
  const ledger = join(ROOT, "plugin", "shared", "outbound", "ledger.ts");
  const script = `import { recordCall, defaultLedgerPath } from ${JSON.stringify(ledger)};
const at = Date.now();
const call = { path: defaultLedgerPath(), system: "linear", credential: "linear:test", operation: "Queue", caller: "tick:one", unit: "points", durationMs: 10 };
recordCall({ ...call, at: at - 3_600_000, cost: 100 });
recordCall({ ...call, at, cost: 200 });
recordCall({ ...call, at, caller: "skill:pickup", cost: null });`;
  expectSpawnExit(
    Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
      env: m.env,
      stdout: "pipe",
      stderr: "pipe",
    }),
    0,
    "seeding the ledger",
  );
}
