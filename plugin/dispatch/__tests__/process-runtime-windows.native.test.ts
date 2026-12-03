/**
 * The process runtime on native Windows, against the real system: the
 * working-directory probe, the reuse checks that read it, and a run started
 * and retired through Task Scheduler. Skipped on every other platform.
 * `.github/workflows/windows-process-runtime.yml` runs this file on a
 * GitHub-hosted Windows runner as a standard local user the job creates,
 * logged on in a session of its own, and names that user in
 * `JIG_WINDOWS_VERIFY_USER`; run by hand, it uses whoever runs it.
 *
 * - A shell working in a worktree, or in a directory under it, holds the
 *   worktree: the probe names it, and the idle-holder check and the process
 *   runtime's sessions refuse the tree; a sibling sharing the tree's name as
 *   a prefix is not held; the tree is free once the shells end.
 * - A probe that cannot answer refuses the tree too.
 * - A run submitted through Task Scheduler starts as this user, in the
 *   working directory and with the exact arguments the task names and none
 *   of the submitting process's environment; it holds its worktree while it
 *   runs, its exit status reads back from Task Scheduler, retiring it
 *   removes its task (twice over: a task already gone is retired) and the
 *   tree reads free.
 *
 * What it does not run: the wrapper itself (`run.ts process-entry`) and an
 * agent pass, which need an account; the run here is a small script in the
 * wrapper's place, submitted through the same `submitProcessRun`.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { holderVerdict } from "../../shared/idle-holder.ts";
import {
  localContext,
  localRunner,
  type Context,
  type Runner,
} from "../../shared/orca-workspace/runner.ts";
import { cwdHolders, type ProbeRun } from "../../shared/process-cwd.ts";
import { currentMs } from "../../shared/time.ts";
import { windowsPathKey, windowsPowerShell } from "../../shared/windows-cwd.ts";
import type { submitProcessRun } from "../lib/runtime/process-launch.ts";
import { processJobName } from "../lib/runtime/process-service.ts";
import {
  parseWhoamiSid,
  taskPresenceCommand,
} from "../lib/runtime/process-task-scheduler.ts";

const native = it.skipIf(process.platform !== "win32");
const TEST_MS = 240_000;
const POLL_MS = 250;

/** Poll `check` until it holds or `deadlineMs` passes; whether it held. */
async function until(
  check: () => boolean | Promise<boolean>,
  deadlineMs: number,
): Promise<boolean> {
  const end = currentMs() + deadlineMs;
  for (;;) {
    if (await check()) return true;
    if (currentMs() >= end) return false;
    await Bun.sleep(POLL_MS);
  }
}

const probe: ProbeRun = (argv, cwd) =>
  localRunner(argv, {
    timeoutMs: 120_000,
    ...(cwd === undefined ? {} : { cwd }),
  });

/** A probe whose listing fails as a broken helper would, every other command run as asked. */
const brokenListing = (argv: string[]): string[] =>
  /powershell\.exe$/i.test(argv[0] ?? "") && argv.includes("-EncodedCommand")
    ? [argv[0] as string, "-NoProfile", "-NonInteractive", "-Command", "exit 5"]
    : argv;

function pidsIn(tree: string, run: ProbeRun = probe): string[] | string {
  const answer = cwdHolders(run, tree);
  return "pids" in answer ? answer.pids : answer.unknown;
}

/** The pids in the tree, naming the program of a process the probe blocks on. */
function seenIn(tree: string): string[] | string {
  const answer = pidsIn(tree);
  if (Array.isArray(answer)) return answer;
  const pid = /process (\d+)/.exec(answer)?.[1];
  if (pid === undefined) return answer;
  const named = Bun.spawnSync(
    ["tasklist.exe", "/v", "/fo", "csv", "/nh", "/fi", `PID eq ${pid}`],
    { stdout: "pipe", stderr: "pipe", windowsHide: true },
  );
  return `${answer}: ${named.stdout.toString().trim()}`;
}

let root = "";
let repo = "";
let tree = "";
let sibling = "";
let home = "";

function git(...argv: string[]): string {
  const out = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      ...argv,
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(out, 0, `git ${argv.join(" ")}`);
  return out.stdout.toString();
}

beforeAll(() => {
  if (process.platform !== "win32") return;
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-native-")));
  repo = join(root, "repo");
  tree = join(root, "wt");
  sibling = join(root, "wt2");
  home = join(root, "home");
  for (const dir of [repo, sibling, home]) mkdirSync(dir, { recursive: true });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "fixture");
  const origin = join(root, "origin.git");
  git("init", "-q", "--bare", origin);
  git("remote", "add", "origin", origin);
  git("worktree", "add", "-q", "-b", "item", tree);
  git("push", "-q", "origin", "main", "item");
  mkdirSync(join(tree, "sub"));
});

afterAll(() => {
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

/** A shell that waits on its input, working in `cwd`, until it is killed. */
function shell(cwd: string) {
  return Bun.spawn(["cmd.exe", "/d", "/q", "/k"], {
    cwd,
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
    windowsHide: true,
  });
}

/**
 * Run `body` in a child process with its own home (where the dispatcher's
 * state lives) and an environment entry the scheduled run must not see;
 * its last line of output, read as JSON.
 */
function inChild(body: string, ...args: string[]): unknown {
  const fixture = join(root, `fixture-${randomBytes(4).toString("hex")}.ts`);
  writeFileSync(fixture, body);
  const child = Bun.spawnSync([process.execPath, fixture, ...args], {
    cwd: root,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      JIG_NATIVE_TICK_MARKER: "tick-only",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(child, 0, "fixture");
  const lines = child.stdout.toString().trim().split(/\r?\n/);
  return JSON.parse(lines.at(-1) ?? "null");
}

const moduleUrl = (path: string) =>
  JSON.stringify(pathToFileURL(resolve(import.meta.dir, path)).href);

/**
 * The process runtime's sessions for the repository, the tree's count of
 * processes it cannot account for and why; `broken` gives it a probe whose
 * listing fails.
 */
function treeSessions(broken: boolean): { count: number; reason?: string } {
  const listed = inChild(`
import { localProbe, processRuntime } from ${moduleUrl("../lib/runtime/process.ts")};
import { windowsPathKey } from ${moduleUrl("../../shared/windows-cwd.ts")};
const local = localProbe(120);
const broken = ${broken};
const runtime = processRuntime(
  { runtimeTimeoutMs: 120_000, workspaceTimeoutMs: 120_000 },
  (argv, cwd, limit) =>
    local(
      broken && argv.includes("-EncodedCommand")
        ? [argv[0], "-NoProfile", "-NonInteractive", "-Command", "exit 5"]
        : argv,
      cwd,
      limit,
    ),
);
const listed = await runtime.sessions(
  { path: ${JSON.stringify(repo)}, slug: "example-org/example-repo", defaultBranch: "main" },
  { keys: null, branchPattern: "", pullRequests: [] },
);
if (!listed.ok) throw new Error(listed.reason);
const found = listed.workspaces.find(
  (w) => windowsPathKey(w.path) === windowsPathKey(${JSON.stringify(tree)}),
);
if (found === undefined) throw new Error("the worktree is not listed");
console.log(JSON.stringify({ count: found.unverifiableTerminals, reason: found.unverifiableReason }));
`);
  return listed as { count: number; reason?: string };
}

/** The idle-holder check's verdict on the tree, run through `runner`. */
function holder(runner: Runner = localRunner) {
  const ctx: Context = { ...localContext(() => undefined), run: runner };
  return holderVerdict(ctx, {
    path: tree,
    branch: "item",
    remote: "origin",
    drivers: () => [],
  });
}

/** Why the idle-holder check refuses the tree. */
function holderReasons(runner: Runner = localRunner): string[] {
  const verdict = holder(runner);
  expect(verdict.idle).toBe(false);
  return verdict.idle ? [] : verdict.reasons;
}

describe("worktree occupancy on native Windows", () => {
  native(
    "a shell in the worktree or under it holds it, a sibling sharing its prefix does not, and the tree is free once they end",
    async () => {
      const top = shell(tree);
      const deep = shell(join(tree, "sub"));
      const side = shell(sibling);
      const shells = [top, deep, side];
      try {
        await until(() => {
          const pids = pidsIn(tree);
          return (
            Array.isArray(pids) &&
            pids.includes(String(top.pid)) &&
            pids.includes(String(deep.pid))
          );
        }, 60_000);
        expect(seenIn(tree)).toEqual(
          expect.arrayContaining([String(top.pid), String(deep.pid)]),
        );
        expect(pidsIn(tree)).not.toContain(String(side.pid));
        expect(pidsIn(sibling)).toContain(String(side.pid));
        expect(pidsIn(sibling)).not.toContain(String(top.pid));
        // The tree compares as Windows compares paths.
        expect(pidsIn(tree.toUpperCase().replace(/\\/g, "/"))).toContain(
          String(top.pid),
        );

        const reasons = holderReasons();
        expect(
          reasons.some(
            (r) =>
              r.includes(String(top.pid)) && /working directory in it/.test(r),
          ),
        ).toBe(true);
        expect(treeSessions(false).count).toBeGreaterThanOrEqual(2);
      } finally {
        for (const each of shells) each.kill();
        await Promise.all(shells.map((each) => each.exited));
      }

      expect(
        await until(() => {
          const pids = pidsIn(tree);
          return Array.isArray(pids) && pids.length === 0;
        }, 60_000),
      ).toBe(true);
      expect(pidsIn(tree)).toEqual([]);
      expect(holder()).toMatchObject({ idle: true });
      expect(treeSessions(false)).toEqual({ count: 0 });
    },
    TEST_MS,
  );

  native(
    "a probe that cannot answer refuses the tree",
    () => {
      const broken: ProbeRun = (argv, cwd) => probe(brokenListing(argv), cwd);
      const answer = pidsIn(tree, broken);
      expect(answer).toMatch(/the Windows process listing failed \(exit 5\)/);
      const reasons = holderReasons((argv, options) =>
        localRunner(brokenListing(argv), options),
      );
      expect(
        reasons.some((r) =>
          r.startsWith("whether a process works in it cannot be told"),
        ),
      ).toBe(true);
      const sessions = treeSessions(true);
      expect(sessions.count).toBeGreaterThanOrEqual(1);
      expect(sessions.reason).toMatch(/the Windows process listing failed/);
    },
    TEST_MS,
  );
});

/** What the scheduled run recorded about itself. */
interface Recorded {
  pid: number;
  startedIn: string;
  who: string;
  args: string[];
  marker: string | null;
}

/** The task's state, last result and logon type, as Task Scheduler reports them. */
function taskInfo(job: string): {
  State: string;
  Result: number;
  LogonType: string;
} | null {
  const out = localRunner([
    windowsPowerShell(),
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `$t = Get-ScheduledTask -TaskPath '\\Jig\\' -TaskName '${job}' -ErrorAction SilentlyContinue; if ($null -eq $t) { exit 3 }; $i = $t | Get-ScheduledTaskInfo; [pscustomobject]@{ State = [string]$t.State; Result = [int64]$i.LastTaskResult; LogonType = [string]$t.Principal.LogonType } | ConvertTo-Json -Compress`,
  ]);
  return out.status === 0 ? JSON.parse(out.stdout) : null;
}

function whoami(...args: string[]): string {
  const out = Bun.spawnSync(["whoami.exe", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(out, 0, "whoami");
  return out.stdout.toString();
}

describe("a run through Task Scheduler on native Windows", () => {
  native(
    "starts as this user with the task's arguments and none of the submitter's environment, reports its exit, and is retired leaving the tree free",
    async () => {
      const id = `native-${process.pid}-${randomBytes(4).toString("hex")}`;
      const job = processJobName(id);
      const out = join(root, `${id}.json`);
      const release = join(root, `${id}.release`);
      const script = join(root, "record.ts");
      writeFileSync(
        script,
        `
import { spawnSync } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
const [out, release, tree, ...args] = process.argv.slice(2);
const startedIn = process.cwd();
process.chdir(tree);
const who = spawnSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).stdout;
writeFileSync(out + ".tmp", JSON.stringify({ pid: process.pid, startedIn, who, args, marker: process.env.JIG_NATIVE_TICK_MARKER ?? null }));
renameSync(out + ".tmp", out);
const limit = performance.now() + 180_000;
while (!existsSync(release) && performance.now() < limit) await Bun.sleep(100);
process.exit(7);
`,
      );
      const args = ["two words", 'quote"inside', "trailing\\", ""];
      try {
        const submitted = inChild(
          `
import { submitProcessRun } from ${moduleUrl("../lib/runtime/process-launch.ts")};
const [id, ...argv] = process.argv.slice(2);
console.log(JSON.stringify(await submitProcessRun(id, argv, 120_000, [])));
`,
          id,
          process.execPath,
          script,
          out,
          release,
          tree,
          ...args,
        ) as Awaited<ReturnType<typeof submitProcessRun>>;
        expect(submitted).toEqual({
          ok: true,
          detail: `started process run ${job}`,
        });

        expect(await until(() => existsSync(out), 120_000)).toBe(true);
        const recorded = JSON.parse(readFileSync(out, "utf8")) as Recorded;
        expect(parseWhoamiSid(recorded.who)).toBe(
          parseWhoamiSid(whoami("/user", "/fo", "csv", "/nh")),
        );
        const user = process.env.JIG_WINDOWS_VERIFY_USER;
        if (user !== undefined && user !== "")
          expect(recorded.who.toLowerCase()).toContain(
            `\\${user.toLowerCase()}"`,
          );
        expect(windowsPathKey(recorded.startedIn)).toBe(
          windowsPathKey(resolve(import.meta.dir, "../lib/runtime")),
        );
        expect(recorded.args).toEqual(args);
        expect(recorded.marker).toBeNull();

        const running = taskInfo(job);
        expect(running?.State).toBe("Running");
        expect(running?.LogonType).toBe("Interactive");
        await until(() => {
          const pids = pidsIn(tree);
          return Array.isArray(pids) && pids.includes(String(recorded.pid));
        }, 60_000);
        expect(seenIn(tree)).toContain(String(recorded.pid));
        expect(treeSessions(false).count).toBeGreaterThanOrEqual(1);

        writeFileSync(release, "");
        expect(
          await until(() => {
            const info = taskInfo(job);
            return info !== null && info.State === "Ready" && info.Result === 7;
          }, 120_000),
        ).toBe(true);
        expect(taskInfo(job)).toMatchObject({ State: "Ready", Result: 7 });

        const retire = `
import { retireProcessJob } from ${moduleUrl("../lib/runtime/process-service.ts")};
console.log(JSON.stringify({ problem: await retireProcessJob(process.argv[2], 60) }));
`;
        expect(inChild(retire, id)).toEqual({ problem: null });
        const presence = Bun.spawnSync(taskPresenceCommand(job), {
          stdout: "pipe",
          stderr: "pipe",
        });
        expectSpawnExit(presence, 3, "task lookup after retirement");
        expect(
          existsSync(
            join(
              home,
              ".local",
              "state",
              "jig",
              "dispatch",
              "runs",
              id,
              "run.xml",
            ),
          ),
        ).toBe(false);
        // A task already gone is retired.
        expect(inChild(retire, id)).toEqual({ problem: null });

        expect(
          await until(() => {
            const pids = pidsIn(tree);
            return Array.isArray(pids) && pids.length === 0;
          }, 60_000),
        ).toBe(true);
        expect(treeSessions(false)).toEqual({ count: 0 });
      } finally {
        writeFileSync(release, "");
        Bun.spawnSync(
          ["schtasks.exe", "/Delete", "/TN", `\\Jig\\${job}`, "/F"],
          {
            stdout: "ignore",
            stderr: "ignore",
          },
        );
      }
    },
    TEST_MS,
  );

  // Skipped, never passed, when no account is named: the workflow refuses a skip.
  it.skipIf(
    process.platform !== "win32" || !process.env.JIG_WINDOWS_VERIFY_USER,
  )(
    "runs as the standard user the verification names, never an administrator",
    () => {
      const user = process.env.JIG_WINDOWS_VERIFY_USER as string;
      expect(whoami().trim().toLowerCase()).toEndWith(
        `\\${user.toLowerCase()}`,
      );
      // The Administrators group's identifier, present even when it is only for denying.
      expect(whoami("/groups", "/fo", "csv", "/nh")).not.toContain(
        "S-1-5-32-544",
      );
    },
    TEST_MS,
  );
});
