/**
 * A repository's worktree hooks (M12): executables at fixed paths, read from
 * the worktree itself so each branch runs its own version, and run under a
 * supervisor that ends the hook and every process it started when it fails,
 * outlives its limit, or the tool that started it has gone.
 *
 *   .config/worktree-hooks/create   run in a new worktree, once
 *   .config/worktree-hooks/remove   run in a worktree about to be removed
 *
 * The workspace tools, the dispatcher's Orca opens and `jig gc` run them
 * through here (`orca-workspace/supervised-hook.ts` on the open's side), so
 * a hook runs the same way whichever of them opens or removes the worktree.
 */
import { bunChildEnv } from "../../../../plugin/shared/bun-child.ts";
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  spawnSync as guardedSpawnSync,
  withoutLeakyGitEnv,
} from "../../../../plugin/shared/guarded-git-spawn.ts";
import { HOOK_TIMEOUT_MS, HOOKS_DIR } from "./orca-workspace/limits.ts";
import { JigError } from "../../../../plugin/shared/errors.ts";

export { HOOK_TIMEOUT_MS, HOOKS_DIR };
/** The hook output kept for the log; a dependency install is verbose. */
const HOOK_OUTPUT_BYTES = 256 * 1024 * 1024;
/** How long past a hook's limit its supervisor may take to end it. */
const SUPERVISOR_SLACK_MS = 10_000;

export type Hook = "create" | "remove";

/**
 * The variable every hook run carries, naming the worktree it runs for (its
 * real path). A process the hook leaves running, a build tool's daemon say,
 * keeps it while it keeps the environment it started with, even once it has
 * left the hook's process group: with its lack of a terminal, it is how a
 * process is told apart from a session someone else started in the worktree.
 */
export const HOOK_WORKTREE_ENV = "JIG_HOOK_WORKTREE";

/** `path` with its symbolic links resolved, as the kernel reports a working directory; `path` itself when it cannot be resolved. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** A hook that cannot run: present but not executable. */
export class WorktreeHookError extends JigError<"hook-not-executable"> {
  override name = "WorktreeHookError";
  constructor(reason: string, options?: { cause?: unknown }) {
    super("hook-not-executable", reason, options);
  }
}

/** The hook's path in the worktree, or null when the repository has none. */
export function hookPath(worktree: string, hook: Hook): string | null {
  const path = join(worktree, HOOKS_DIR, hook);
  if (!existsSync(path)) return null;
  try {
    accessSync(path, constants.X_OK);
  } catch {
    throw new WorktreeHookError(
      `${path} exists but is not executable; chmod +x it`,
    );
  }
  return path;
}

/**
 * Runs a hook under a supervisor: a `bun -e` script, since `bun` is on every
 * machine the tool runs on, including a `--host` that has only its bundle.
 * The supervisor starts the hook as the leader of a session and process group
 * of its own (`setsid`, which needs no terminal, where a shell's `set -m`
 * turns job control off without one), and writes its own process id and then
 * the group's to the file it is given, so a waiter can tell while any part of
 * the run, the hook's own children included, is still alive. It ends the
 * whole group when the hook fails, when it outlives its limit, when the
 * supervisor is signalled or fails (a record it cannot write included: its
 * cleanup is in place before the hook starts), and when the tool that started
 * it has gone: a failed run, or one whose tool was killed (by a launcher's or
 * SSH session's deadline), leaves nothing running, with a group record or
 * without one.
 * Arguments: the record file (`-` for none), the hook, its limit in
 * milliseconds and the tool's process id.
 */
export const SUPERVISOR = `
const fs = require("node:fs");
const [file, hook, limitText, ownerText] = process.argv.slice(1);
const owner = Number(ownerText);
const record = (line) => file !== "-" && fs.appendFileSync(file, line + "\\n");
let child;
const end = (code, why) => {
  if (why) console.error(why);
  if (child) try { process.kill(-child.pid, "SIGKILL"); } catch {}
  process.exit(code);
};
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => end(143));
const failed = (error) => end(1, "the supervisor of " + hook + " failed (" + (error?.message ?? error) + "); ended the hook");
process.on("uncaughtException", failed);
process.on("unhandledRejection", failed);
// The same start as processStart in orca-workspace/process-start.ts reads, which this script
// cannot import; empty when it cannot be read, and the id alone is recorded.
const startOf = (pid) => {
  try {
    if (process.platform === "linux") {
      const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return /^[0-9]+$/.test(ticks ?? "") ? boot + ":" + ticks : "";
    }
    const ps = Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: 10000 });
    const text = ps.stdout.toString().trim();
    return ps.exitCode === 0 ? text.replace(/\\s+/g, "_") : "";
  } catch {
    return "";
  }
};
const named = (role, pid) => { const start = startOf(pid); return role + " " + pid + (start ? " " + start : ""); };
if (file !== "-") fs.writeFileSync(file, "");
record(named("wrapper", process.pid));
try {
  const { BUN_BE_BUN: _asBun, ...hookEnv } = process.env;
  child = Bun.spawn([hook], { detached: true, stdin: "ignore", stdout: "inherit", stderr: "inherit", env: hookEnv });
} catch (error) {
  console.error("could not start " + hook + ": " + error.message);
  process.exit(127);
}
try {
  record(named("group", child.pid));
} catch (error) {
  end(1, "could not record the process group of " + hook + " (" + error.message + "); ended it");
}
const deadline = Date.now() + Number(limitText);
const ownerGone = () => {
  if (process.ppid !== owner) return true;
  try { process.kill(owner, 0); return false; } catch (error) { return error.code === "ESRCH"; }
};
const watch = setInterval(() => {
  if (ownerGone()) end(143, "the workspace tool that ran " + hook + " has ended; ending the hook");
  if (Date.now() >= deadline) end(124, hook + " did not finish within its limit of " + Math.round(Number(limitText) / 1000) + " seconds; ended it");
}, 500);
await child.exited;
clearInterval(watch);
const code = child.exitCode ?? 1;
if (code !== 0) end(code);
process.exit(0);
`;

/** `env` without the session's `JIG__` and `JIG_OVERLAY` configuration overrides. */
function withoutSessionOverrides(
  env: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !key.startsWith("JIG__") && key !== "JIG_OVERLAY",
    ),
  );
}

/** How a supervised hook run ended, with its output. */
export interface HookRun {
  /** The supervisor's exit status; null when it was killed. */
  status: number | null;
  /** Why the supervisor could not be run or waited for, when it could not. */
  error?: Error;
  /** The hook's output lines, standard output first. */
  lines: string[];
}

/** The plugin's startup configuration for Bun, which has no checkout preloads. */
const TRUSTED_BUNFIG = fileURLToPath(
  new URL("../../../../plugin/runtime/bunfig.toml", import.meta.url),
);

/**
 * How the supervisor's Bun starts, and the directory to remove afterwards. Its
 * working directory is the checkout being retired, so it ignores the checkout's
 * environment files and reads the plugin's trusted configuration instead of the
 * checkout's `bunfig.toml`. Where that file is not beside this one (a bundle
 * sent to a host holds this module alone), an empty one in a directory of its
 * own stands in: the startup never falls back to the checkout's.
 */
function supervisorStartup(): { args: string[]; cleanup: string | null } {
  if (existsSync(TRUSTED_BUNFIG))
    return {
      args: ["--no-env-file", `--config=${TRUSTED_BUNFIG}`],
      cleanup: null,
    };
  const dir = mkdtempSync(join(tmpdir(), "jig-bunfig-"));
  const empty = join(dir, "bunfig.toml");
  writeFileSync(empty, "");
  return { args: ["--no-env-file", `--config=${empty}`], cleanup: dir };
}

/**
 * Run `path` in `worktree` under the supervisor, for at most `limitMs`.
 * With `groupFile`, the hook's process group is recorded there, so a caller
 * can end what a failed run left behind.
 */
export function superviseHook(
  worktree: string,
  path: string,
  limitMs: number,
  groupFile?: string,
): HookRun {
  const startup = supervisorStartup();
  const result = guardedSpawnSync(
    process.execPath,
    [
      ...startup.args,
      "-e",
      SUPERVISOR,
      groupFile ?? "-",
      path,
      String(limitMs),
      String(process.pid),
    ],
    {
      cwd: worktree,
      env: bunChildEnv({
        ...withoutSessionOverrides(withoutLeakyGitEnv()),
        [HOOK_WORKTREE_ENV]: realPath(worktree),
      }),
      timeout: limitMs + SUPERVISOR_SLACK_MS,
      maxBuffer: HOOK_OUTPUT_BYTES,
    },
  );
  if (startup.cleanup !== null)
    rmSync(startup.cleanup, { recursive: true, force: true });
  const lines: string[] = [];
  for (const stream of [result.stdout, result.stderr])
    for (const line of (stream ?? "").split("\n"))
      if (line !== "") lines.push(line);
  return {
    status: result.status,
    ...(result.error === undefined ? {} : { error: result.error }),
    lines,
  };
}

/** A failed run's message, naming the hook; null when it succeeded. */
export function hookFailure(path: string, run: HookRun): string | null {
  if (run.status === 0 && run.error === undefined) return null;
  return run.error === undefined
    ? `${path} failed (exit ${run.status ?? "none: killed"})`
    : `${path} did not complete: ${run.error.message}`;
}
