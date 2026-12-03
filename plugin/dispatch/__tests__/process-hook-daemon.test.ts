/**
 * dispatch --apply through a whole tick on the default process runtime, in a
 * repository whose worktree create hook leaves a daemon running in the new
 * worktree (as a build tool's install does): the daemon is the dispatcher's
 * own preparation, so the pickup it was prepared for launches in the same
 * tick. A process the dispatcher did not start, working in the item's
 * workspace, still holds the pickup with the message it always gave.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  HOOK_TIMEOUT_MS,
  HOOK_WORKTREE_ENV,
} from "../../shared/worktree-hooks.ts";
import { readRecord } from "../lib/launches.ts";
import type { TickReceipt } from "../receipts.ts";
import { assignedIssue, SLUG, type World, world } from "./fixtures.ts";
import {
  account,
  dispatchState,
  machineFile,
  waitFor,
} from "./launch-fixtures.ts";
import { claudeRuns, withOrigin } from "./pickup-fixtures.ts";

const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
dispatch:
  identity: factory-bot
`;

/**
 * A create hook that starts a daemon in a session of its own, so it leaves
 * the hook's process group and outlives it, working in the new worktree,
 * and records the daemon's pid where the test can end it. The hook waits for
 * that record before it exits.
 */
const DAEMON_HOOK = `#!/bin/sh
setsid sh -c 'echo $$ > "$HOOK_DAEMON_PIDS/daemon-$$"; exec sleep 600' </dev/null >/dev/null 2>&1 &
# The hook ends only once the daemon is running, so the tick that follows
# necessarily sees it.
n=0
while [ -z "$(ls "$HOOK_DAEMON_PIDS" 2>/dev/null)" ] && [ "$n" -lt 500 ]; do
  sleep 0.02
  n=$((n + 1))
done
exit 0
`;

/** What the world's fakes read, kept in the environment the runtime gives its passes and probes. */
const FAKES = [
  "DISPATCH_FAKE_DIR",
  "LEDGER_FAKE_DIR",
  "DRIVE_PR_STATE_DIR",
  "JIG_GITHUB_GRAPHQL_URL",
  "JIG_DISPATCH_DRIVE_SCRIPT",
  "JIG_DISPATCH_DOCTOR_SCRIPT",
  "JIG_USER_LAYER",
  "GH_TOKEN",
];

let current: World | null = null;
const spawned: number[] = [];
let pidDir: string | null = null;

/** Every pid the hook's daemons recorded. */
function daemonPids(): number[] {
  if (pidDir === null || !existsSync(pidDir)) return [];
  return readdirSync(pidDir).map((name) =>
    Number(readFileSync(join(pidDir as string, name), "utf8").trim()),
  );
}

afterEach(() => {
  for (const pid of [...spawned.splice(0), ...daemonPids()])
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It has ended already.
    }
  pidDir = null;
  if (current !== null) writeFileSync(join(current.dir, "claude-exit"), "");
  current?.close();
  current = null;
});

/** Run `git` in the world's clone. */
function git(w: World, ...args: string[]): void {
  const r = Bun.spawnSync(["git", "-C", w.repo, ...args], {
    env: w.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(r, 0, `git ${args.join(" ")}`);
}

/** Issue #12 assigned to the factory identity, `pickup` enabled, on the process runtime, with `hook` as the repository's create hook. */
function fixture(hook: string | null): World {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  w.setIssues([assignedIssue(12, "factory-bot", [])]);
  w.setAssigner(12, "maintainer", "WRITE");
  if (hook !== null) {
    const dir = join(w.repo, ".config", "worktree-hooks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "create"), hook);
    chmodSync(join(dir, "create"), 0o755);
    git(w, "add", ".config/worktree-hooks/create");
    git(
      w,
      "-c",
      "user.name=Example",
      "-c",
      "user.email=example@example.com",
      "commit",
      "-q",
      "-m",
      "add a create hook",
    );
  }
  withOrigin(w);
  machineFile(
    w,
    [account(w, "a", "a@example.com")],
    { runtime: undefined, process: { env_keep: FAKES } },
    ["pickup"],
  );
  pidDir = join(w.root, "daemon-pids");
  mkdirSync(pidDir, { recursive: true });
  return w;
}

/** One tick with `--apply` on the process runtime, without a service manager or Orca. */
async function tick(w: World): Promise<TickReceipt> {
  const r = await w.dispatch(["--apply", "--json"], undefined, {
    XDG_RUNTIME_DIR: join(w.root, "absent-manager"),
    ORCA_CLI_COMMAND: join(w.root, "must-not-run-orca"),
    HOOK_DAEMON_PIDS: pidDir ?? "",
  });
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

const launches = (r: { repos: Array<{ launches: unknown[] }> }) =>
  (r.repos[0]?.launches ?? []) as Array<Record<string, unknown>>;

describe.skipIf(process.platform !== "linux")(
  "a process runtime pickup and its worktree's processes",
  () => {
    it("launches in the tick that prepared it, beside the daemon its create hook left", async () => {
      const w = fixture(DAEMON_HOOK);
      const receipt = await tick(w);
      const [started] = launches(receipt);
      expect(started).toMatchObject({
        action: "pickup",
        target: "#12",
        outcome: "launched",
      });
      const record = readRecord(String(started?.record), dispatchState(w));
      const path = realpathSync(record?.workspace?.path ?? "");
      // The daemon outlived the hook and works in the new worktree.
      await waitFor("the daemon's pid", () => daemonPids().length === 1);
      const [daemon] = daemonPids();
      expect(daemon).toBeNumber();
      expect(readlinkSync(`/proc/${daemon}/cwd`)).toBe(path);
      await waitFor("the pass", () => claudeRuns(w).length === 1);
    }, 60_000);

    it("recognizes a daemon while a failed create hook retries in an old worktree", async () => {
      const control = "retry-control";
      const hook = DAEMON_HOOK.replace(
        "#!/bin/sh",
        `#!/bin/sh
if [ ! -e "$HOOK_DAEMON_PIDS/../${control}" ]; then
  touch "$HOOK_DAEMON_PIDS/../${control}"
  exit 4
fi`,
      ).replace(
        "exit 0",
        `while [ ! -e "$HOOK_DAEMON_PIDS/../${control}-finish" ]; do sleep 0.02; done
exit 0`,
      );
      const w = fixture(hook);
      const tree = join(w.root, "retry-tree");
      git(w, "worktree", "add", "-q", "-b", "retry", tree, "main");
      const runHook = `
import { ensureCreateHook, gitDirOf } from ${JSON.stringify(resolve(import.meta.dir, "../../shared/orca-workspace/hooks.ts"))};
import { localContext } from ${JSON.stringify(resolve(import.meta.dir, "../../shared/orca-workspace/runner.ts"))};
import { supervisedHook } from ${JSON.stringify(resolve(import.meta.dir, "../../shared/orca-workspace/supervised-hook.ts"))};
const port = { host: localContext(() => {}), runHook: supervisedHook };
const tree = ${JSON.stringify(tree)};
try {
  ensureCreateHook(port, tree, gitDirOf(port, tree));
} catch (error) {
  console.error(String(error));
  process.exit(4);
}
`;
      const start = () =>
        Bun.spawn([process.execPath, "-e", runHook], {
          cwd: w.root,
          env: { ...w.env, HOOK_DAEMON_PIDS: pidDir ?? "" },
          stdout: "pipe",
          stderr: "pipe",
        });
      const first = start();
      const [firstOut, firstError, firstExit] = await Promise.all([
        new Response(first.stdout).text(),
        new Response(first.stderr).text(),
        first.exited,
      ]);
      expectSpawnExit(
        { stdout: firstOut, stderr: firstError, exitCode: firstExit },
        4,
      );
      expect(firstError).toContain("fix the hook");
      const aged = (Date.now() - HOOK_TIMEOUT_MS - 60_000) / 1000;
      utimesSync(join(tree, ".git"), aged, aged);
      const retry = start();
      try {
        await waitFor("the retry's daemon", () => daemonPids().length === 1);
        const [daemon] = daemonPids();
        const result = Bun.spawnSync(
          [
            process.execPath,
            "-e",
            `
import { localProbe, processRuntime } from ${JSON.stringify(resolve(import.meta.dir, "../lib/runtime/process.ts"))};
const probe = localProbe(5);
const runtime = processRuntime(
  { runtimeTimeoutMs: 5_000, workspaceTimeoutMs: 5_000 },
  (argv, cwd, timeout) => argv.length === 3
    ? Promise.resolve({ status: 0, stdout: ${JSON.stringify(`/proc/${daemon}\t${tree}\n`)}, stderr: "" })
    : probe(argv, cwd, timeout),
);
const listed = await runtime.sessions(
  { path: ${JSON.stringify(w.repo)}, slug: ${JSON.stringify(SLUG)}, defaultBranch: "main" },
  { keys: null, branchPattern: "", pullRequests: [] },
);
if (!listed.ok) throw new Error(listed.reason);
console.log(listed.workspaces.find((workspace) => workspace.path === ${JSON.stringify(tree)})?.unverifiableTerminals);
`,
          ],
          { cwd: w.root, env: w.env },
        );
        expectSpawnExit(result, 0);
        expect(result.stdout.toString().trim()).toBe("0");
      } finally {
        writeFileSync(join(w.root, `${control}-finish`), "");
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(retry.stdout).text(),
          new Response(retry.stderr).text(),
          retry.exited,
        ]);
        expectSpawnExit({ stdout, stderr, exitCode }, 0);
      }
    }, 60_000);

    it("still holds a pickup whose workspace a process the dispatcher did not start works in", async () => {
      const w = fixture(null);
      const tree = join(w.root, "ws-12");
      git(w, "worktree", "add", "-q", "-b", "12-issue-12", tree, "main");
      // A person's shell, and one whose environment names another worktree as a hook's.
      for (const env of [{}, { [HOOK_WORKTREE_ENV]: realpathSync(w.repo) }]) {
        const shell = Bun.spawn(["sleep", "600"], {
          cwd: tree,
          env: { ...w.env, ...env },
          stdio: ["ignore", "ignore", "ignore"],
        });
        spawned.push(shell.pid);
        await waitFor("the shell", () => {
          try {
            return (
              readlinkSync(`/proc/${shell.pid}/cwd`) === realpathSync(tree)
            );
          } catch {
            return false;
          }
        });
      }
      const receipt = await tick(w);
      expect(launches(receipt)).toEqual([]);
      expect(JSON.stringify(receipt.repos[0])).toContain(
        `workspace ${tree} has 2 terminal(s) whose agents the runtime cannot report`,
      );
      expect(claudeRuns(w)).toEqual([]);
    }, 60_000);
  },
);
