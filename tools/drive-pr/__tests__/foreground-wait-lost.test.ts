import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { processTable } from "../../../plugin/shared/process-table.ts";
import {
  identityTargetsGone,
  signalIdentityTargets,
} from "../../../plugin/shared/process-tree.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  byPlatform,
  skipsOnWindows,
} from "../../../lib/test-helpers/windows-skip.ts";
import { hostEnv } from "../../../lib/test-helpers/host-env.ts";

// A launch whose runner cannot be waited on: refused up front under Codex,
// whose tool calls end the processes they start, and reported as lost, with
// the command's last output, when its runner disappears anyway.
const SCRIPT = resolve(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/foreground-wait.ts",
);
const T = 60_000;
const PACING = {
  DRIVE_PR_FOREGROUND_WAIT_POLL_MS: "100",
  DRIVE_PR_FOREGROUND_WAIT_TRACK_MS: "200",
  DRIVE_PR_FOREGROUND_WAIT_KILL_GRACE_MS: "1000",
};
const bunCommand = (source: string) => [process.execPath, "-e", source];
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "fgwait-lost-"));
  tracked = [];
});

const stateRoot = () => join(cwd, ".context", "foreground-wait");
const generation = () => join(stateRoot(), "gen-1");
const pidOf = (name: string): number | null => {
  const file = join(generation(), name);
  return existsSync(file)
    ? Number.parseInt(readFileSync(file, "utf8"), 10)
    : null;
};

/** Fixture processes by creation identity, so a reused pid is never signalled. */
type Identity = { pid: number; start: string };
let tracked: Identity[] = [];
/** Record the runner's and the command's identities while they are alive. */
const track = async () => {
  const rows = await processTable();
  for (const name of ["runner.pid", "cmd.pid"]) {
    const pid = pidOf(name);
    const row = rows?.find((r) => r.pid === pid);
    if (row && !tracked.some((t) => t.pid === row.pid))
      tracked.push({ pid: row.pid, start: row.start });
  }
};

afterEach(async () => {
  // Only identities captured while the fixture owned them: the pid files
  // outlive their processes, so reading them here could adopt a reused pid.
  await signalIdentityTargets(tracked, "SIGKILL");
  tracked = [];
  rmSync(cwd, { recursive: true, force: true });
});

const spawnScript = (
  env: Record<string, string | undefined>,
  ...args: string[]
) =>
  Bun.spawnSync([process.execPath, SCRIPT, ...args], {
    cwd,
    stderr: "pipe",
    env,
  });
const run = (...args: string[]) =>
  spawnScript({ ...hostEnv, ...PACING }, ...args);
const out = (r: ReturnType<typeof run>) => r.stdout.toString();

/** The environment of a Codex tool call: Codex's variables, no Claude Code. */
const codexEnv = (extra: Record<string, string> = {}) => {
  const env: Record<string, string | undefined> = { ...hostEnv, ...PACING };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return { ...env, CODEX_THREAD_ID: "thread-under-test", ...extra };
};

test(
  "launch refuses under Codex, names the fallback and starts nothing",
  () => {
    const marker = join(cwd, "ran");
    const refused = spawnScript(
      codexEnv(),
      "launch",
      "--",
      ...bunCommand(
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1")`,
      ),
    );
    expectSpawnExit(refused, 4);
    const said = refused.stderr.toString();
    expect(said).toContain("CODEX_THREAD_ID is set");
    expect(said).toContain("exec_command");
    expect(said).toContain("write_stdin");
    expect(existsSync(stateRoot())).toBe(false);
    expect(existsSync(marker)).toBe(false);
  },
  T,
);

test(
  "CODEX_HOME alone, a configuration directory, does not refuse a launch",
  () => {
    const launched = spawnScript(
      codexEnv({ CODEX_HOME: "/nonexistent/codex-home" }),
      "launch",
      "--",
      ...bunCommand("console.log('ok')"),
    );
    // codexEnv always adds CODEX_THREAD_ID; drop it to leave only CODEX_HOME.
    expectSpawnExit(launched, 4);
    const env: Record<string, string | undefined> = codexEnv({
      CODEX_HOME: "/nonexistent/codex-home",
    });
    delete env.CODEX_THREAD_ID;
    const homeOnly = spawnScript(
      env,
      "launch",
      "--",
      ...bunCommand("console.log('ok')"),
    );
    expectSpawnExit(homeOnly, 0);
    const waited = run("wait");
    expectSpawnExit(waited, 0);
  },
  T,
);

test(
  "a Claude Code session that inherited Codex's variables still launches",
  () => {
    const launched = spawnScript(
      codexEnv({ CLAUDECODE: "1" }),
      "launch",
      "--",
      ...bunCommand("console.log('ok')"),
    );
    expectSpawnExit(launched, 0);
    const waited = run("wait");
    expectSpawnExit(waited, 0);
    expect(out(waited)).toContain("ok");
  },
  T,
);

/** Launch, capturing the fixture's identities before the exit assertion can throw. */
const launchTracked = async (...command: string[]) => {
  const launched = run("launch", "--", ...command);
  await track();
  expectSpawnExit(launched, 0);
};

/** Kill the runner and its command, then wait until both identities are gone; an unreadable table keeps polling. */
const loseRunner = async (deadline: number) => {
  await track();
  // signalIdentityTargets signals last-first: the runner must go before its command.
  await signalIdentityTargets([...tracked].reverse(), "SIGKILL");
  while (!(await identityTargetsGone(tracked))) {
    expect(Date.now()).toBeLessThan(deadline);
    await sleepMs(20);
  }
  tracked = [];
};
const logSize = () => {
  const file = join(generation(), "log");
  return existsSync(file) ? readFileSync(file).length : 0;
};
const untilLogSize = async (size: number, deadline: number) => {
  await track();
  while (logSize() < size) {
    await track();
    expect(Date.now()).toBeLessThan(deadline);
    await sleepMs(20);
  }
};

test(
  "a lost runner is reported lost with the command's last output, even output already relayed",
  async () => {
    await launchTracked(
      ...bunCommand('console.log("last words"); setInterval(() => {}, 1000)'),
    );
    const log = () => join(generation(), "log");
    const deadline = Date.now() + 20_000;
    while (
      !(existsSync(log()) && readFileSync(log(), "utf8").includes("last words"))
    ) {
      await track();
      expect(Date.now()).toBeLessThan(deadline);
      await sleepMs(20);
    }
    await track();
    const running = run("wait", "--max-sec", "1");
    expectSpawnExit(running, 20);
    expect(out(running)).toContain("last words");

    // The runner goes first, so it cannot publish a result for its command.
    await loseRunner(deadline);

    const lost = run("wait", "--max-sec", "30");
    expectSpawnExit(lost, 21);
    expect(out(lost)).toContain("runner was lost before it published a result");
    expect(out(lost)).toContain("last words");
  },
  T,
);

test(
  "a lost runner's report shows the final 4 KiB of a log that was already relayed",
  async () => {
    const deadline = Date.now() + 30_000;
    const go = join(cwd, "go");
    await launchTracked(
      ...bunCommand(
        `const fs = require("node:fs");
process.stdout.write("a".repeat(6000));
const t = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(go)})) {
    clearInterval(t);
    process.stdout.write("b".repeat(1000));
    setInterval(() => {}, 1000);
  }
}, 20);`,
      ),
    );
    await untilLogSize(6000, deadline);
    // Everything so far is relayed, so only the 4 KiB floor can show it again.
    expectSpawnExit(run("wait", "--max-sec", "1"), 20);
    writeFileSync(go, "1");
    await untilLogSize(7000, deadline);
    await loseRunner(deadline);

    const lost = run("wait", "--max-sec", "30");
    expectSpawnExit(lost, 21);
    // Partially unseen: 1000 unseen bytes, so the tail is the final 4096.
    expect(out(lost)).toContain(`${"a".repeat(3096)}${"b".repeat(1000)}`);
    expect(out(lost)).not.toContain("a".repeat(3097));
  },
  T,
);

test(
  "a lost runner's report shows all of an unseen log larger than 4 KiB",
  async () => {
    const deadline = Date.now() + 30_000;
    await launchTracked(
      ...bunCommand(
        'process.stdout.write("a".repeat(10000)); setInterval(() => {}, 1000)',
      ),
    );
    await untilLogSize(10000, deadline);
    await loseRunner(deadline);

    const lost = run("wait", "--max-sec", "30");
    expectSpawnExit(lost, 21);
    expect(out(lost)).toContain("a".repeat(10000));
  },
  T,
);

test(
  "a lost runner's report keeps exactly 4 KiB of a log wholly relayed",
  async () => {
    const deadline = Date.now() + 30_000;
    await launchTracked(
      ...bunCommand(
        'process.stdout.write("a".repeat(5904) + "b".repeat(4096)); setInterval(() => {}, 1000)',
      ),
    );
    await untilLogSize(10000, deadline);
    expectSpawnExit(run("wait", "--max-sec", "1"), 20);
    await loseRunner(deadline);

    const lost = run("wait", "--max-sec", "30");
    expectSpawnExit(lost, 21);
    expect(out(lost)).toContain("final 4096 bytes");
    expect(out(lost)).toContain("b".repeat(4096));
    expect(out(lost)).not.toContain("aaaa");
  },
  T,
);

test(
  "a launch lost before its runner wrote a log says so rather than calling the command silent",
  () => {
    // A launcher that recorded itself and is gone, with nothing after it.
    const gone = Bun.spawnSync([process.execPath, "-e", ""]);
    expectSpawnExit(gone, 0);
    mkdirSync(generation(), { recursive: true });
    writeFileSync(join(generation(), "launcher.pid"), `${gone.pid}\n`);
    const lost = run("wait", "--max-sec", "5");
    expectSpawnExit(lost, 21);
    expect(out(lost)).toContain("no log was written");
    expect(out(lost)).not.toContain("the command wrote no output");
  },
  T,
);

test(
  "a lost runner is still reported when the relay cursor cannot be written",
  async () => {
    const deadline = Date.now() + 30_000;
    await launchTracked(
      ...bunCommand(
        'process.stdout.write("a".repeat(100)); setInterval(() => {}, 1000)',
      ),
    );
    await untilLogSize(100, deadline);
    await loseRunner(deadline);
    // A directory where the cursor file belongs: neither readable nor writable.
    mkdirSync(join(generation(), "log.cursor"));

    const lost = run("wait", "--max-sec", "30");
    expectSpawnExit(lost, 21);
    expect(out(lost)).toContain("a".repeat(100));
    expect(out(lost)).toContain("runner was lost before it published a result");
  },
  T,
);

test.each([
  ["1oops"],
  ["0"],
  ["-1"],
  ["1e2"],
  ["9007199254740991"],
  ["missing"],
])(
  "wait rejects an invalid --max-sec value (%s) before reading launch state",
  (value) => {
    const args = value === "missing" ? [] : [value];
    const refused = run("wait", "--max-sec", ...args);
    expectSpawnExit(refused, 2);
    expect(refused.stderr.toString()).toContain("--max-sec");
  },
  T,
);

test(
  "wait and launch exclude a reused process number",
  () => {
    mkdirSync(generation(), { recursive: true });
    for (const name of ["launcher.pid", "runner.pid", "cmd.pid"])
      writeFileSync(
        join(generation(), name),
        `${process.pid}\nTue Jan 1 00:00:00 2000\n"Etc/UTC"\n`,
      );
    expectSpawnExit(run("wait", "--max-sec", "1"), 21);
    expect(existsSync(join(generation(), "result.json"))).toBe(false);
    expectSpawnExit(
      run("launch", "--", ...bunCommand("console.log('fresh')")),
      0,
    );
    expectSpawnExit(run("wait", "--max-sec", "5"), 0);
  },
  T,
);

test.skipIf(
  skipsOnWindows(
    "process-lifecycle",
    "POSIX ps writes starts in the caller's timezone",
  ),
)(
  "wait and launch recognize the same live generation from a different timezone",
  async () => {
    const launched = spawnScript(
      { ...hostEnv, ...PACING, TZ: "Pacific/Honolulu" },
      "launch",
      "--",
      ...bunCommand("setInterval(() => {}, 1000)"),
    );
    expectSpawnExit(launched, 0);
    // Use this test process's native snapshots for cleanup, before asserting.
    await track();
    const env = { ...hostEnv, ...PACING, TZ: "Pacific/Kiritimati" };
    expectSpawnExit(spawnScript(env, "wait", "--max-sec", "1"), 20);
    expectSpawnExit(spawnScript(env, "launch", "--", ...bunCommand("")), 3);
    const legacy = join(generation(), "launcher.pid");
    writeFileSync(legacy, `${pidOf("launcher.pid")}\n`);
    expectSpawnExit(spawnScript(env, "wait", "--max-sec", "1"), 20);
  },
  T,
);

test(
  "the runner responds to launch cancellation while command snapshots are unavailable",
  () => {
    const native = byPlatform("native source of process identity", {
      windows: "powershell.exe",
      posix: "ps",
    });
    const actual = Bun.which(native);
    expect(actual).not.toBeNull();
    const shim = join(cwd, "shim");
    mkdirSync(shim);
    const registry = join(cwd, "registry");
    mkdirSync(registry);
    const runnerPid = join(generation(), "runner.pid");
    const cancel = join(generation(), "cancel");
    const heldProbe = join(cwd, "held-probe");
    const resolveCaller = byPlatform(
      "the Windows probe reaches the shim through one more process",
      { windows: "true", posix: "false" },
    );
    writeFakeProgram(
      join(shim, native),
      `#!/usr/bin/env bun
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    const native = ${JSON.stringify(actual)};
    let caller = process.ppid;
    if (${resolveCaller} && fs.existsSync(${JSON.stringify(runnerPid)}) &&
        !fs.existsSync(${JSON.stringify(cancel)})) {
      // The fake executable is the direct child of the probe's caller.
      const lookup = Bun.spawnSync([native, "-NoProfile", "-Command",
        "(Get-CimInstance Win32_Process -Filter 'ProcessId = " + process.ppid + "').ParentProcessId"]);
      caller = Number.parseInt(lookup.stdout.toString(), 10);
    }
    if (fs.existsSync(${JSON.stringify(runnerPid)}) &&
        caller === Number.parseInt(fs.readFileSync(${JSON.stringify(runnerPid)}, "utf8"), 10)) {
      // A probe that is in flight when the launcher cancels can still complete
      // after it, as a slow native enumeration can in the real runner. Bound
      // the wait so a run that dies before cancelling leaves no orphan.
      const until = Date.now() + 20000;
      if (!fs.existsSync(${JSON.stringify(cancel)})) fs.writeFileSync(${JSON.stringify(heldProbe)}, "1");
      while (
        !fs.existsSync(${JSON.stringify(cancel)}) &&
        Date.now() < until
      ) Bun.sleepSync(5);
      if (!fs.existsSync(${JSON.stringify(cancel)})) process.exit(1);
    }
    const result = Bun.spawnSync([native, ...args], {stdio:["ignore","inherit","inherit"]});
    process.exit(result.exitCode ?? 1);`,
    );
    const launched = spawnScript(
      {
        ...hostEnv,
        ...PACING,
        JIG_PROCESS_REGISTRY_DIR: registry,
        DRIVE_PR_FOREGROUND_WAIT_CANCEL_MS: "4000",
        DRIVE_PR_FOREGROUND_WAIT_KILL_GRACE_MS: "100",
        PATH: `${shim}${delimiter}${process.env.PATH}`,
      },
      "launch",
      "--",
      ...bunCommand(
        'require("node:fs").writeFileSync("started", "1"); setInterval(() => {}, 1000)',
      ),
    );
    expectSpawnExit(launched, 1);
    expect(existsSync(join(cwd, "started"))).toBe(true);
    const result = JSON.parse(
      readFileSync(join(generation(), "result.json"), "utf8"),
    );
    expect(result).toMatchObject({
      exitCode: 125,
      treeWitnessed: true,
      started: true,
      startupSucceeded: false,
      note: "launch cancelled: the command was ended as it started",
    });
    expect(existsSync(heldProbe)).toBe(true);
    const { resultFile } = JSON.parse(
      readFileSync(join(generation(), "runner.identity.json"), "utf8"),
    );
    expect(JSON.parse(readFileSync(resultFile, "utf8"))).toEqual({
      exitCode: 125,
      treeWitnessed: true,
      started: true,
      startupSucceeded: false,
    });
  },
  T,
);

test.each([["runner.pid"], ["cmd.pid"]])(
  "launch reports failure and ends its workload if %s cannot be published",
  async (name) => {
    writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./fault.ts"]\n');
    writeFileSync(
      join(cwd, "fault.ts"),
      `
      import { mock } from "bun:test";
      import * as fs from "node:fs";
      import { basename, dirname, join } from "node:path";
      const rename = fs.renameSync;
      mock.module("node:fs", () => ({
        ...fs,
        renameSync(from, to) {
          if (basename(to) === ${JSON.stringify(name)}) {
            const runner = JSON.parse(fs.readFileSync(join(dirname(to), "runner.identity.json"), "utf8"));
            const targets = [{ pid: runner.pid, start: runner.start }];
            if (basename(to) === "cmd.pid") {
              const [pid, start] = fs.readFileSync(from, "utf8").trim().split("\\n");
              targets.push({ pid: Number(pid), start });
            }
            fs.writeFileSync("failed-identities.json", JSON.stringify(targets));
            throw new Error("pid publication failed");
          }
          rename(from, to);
        },
      }));
    `,
    );
    const launched = spawnScript(
      { ...hostEnv, ...PACING, DRIVE_PR_FOREGROUND_WAIT_TIMEOUT: "5" },
      "launch",
      "--",
      ...bunCommand("setInterval(() => {}, 1000)"),
    );
    // The injected write still owns these identities; a later PID lookup
    // could capture an unrelated process after the original has exited.
    tracked = JSON.parse(
      readFileSync(join(cwd, "failed-identities.json"), "utf8"),
    );
    expectSpawnExit(launched, 1);
    expect(launched.stderr.toString()).toContain(`could not publish ${name}`);
    const result = JSON.parse(
      readFileSync(join(generation(), "result.json"), "utf8"),
    );
    expect(result.startupSucceeded).toBe(false);
    expect(await identityTargetsGone(tracked)).toBe(true);
    expectSpawnExit(run("wait", "--max-sec", "5"), 30);
  },
  T,
);
