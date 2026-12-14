#!/usr/bin/env bun
/**
 * Process-boundary command shims for unattended drive passes on POSIX hosts.
 *
 * Prepending a temporary shim directory to the pass's `PATH` closes the gap
 * left by runtimes that do not run the plugin's pre-tool hook (OpenCode,
 * custom pass commands, Codex without hook trust) and by commands launched
 * outside the hook (such as script files executed by a shell).
 *
 * Each shim forwards non-guarded invocations directly on a shell fast path
 * and invokes this module only when argv carries a guarded git or forge
 * subcommand, reusing `refusalForArgv` from `drive-pass-guard.ts`.
 * `guarded-push.ts` and `start-merge.ts` strip the shim directory from
 * `PATH` via `withoutPassGuardShim` for their own authorized `git` calls;
 * a `base-sync.ts` base merge reaches that same stripped merge through
 * `prepared-merge.ts`, which calls `start-merge.ts`. A person's own session
 * never receives a shim directory.
 *
 * Native Windows is skipped here: batch `.cmd` wrappers cannot forward
 * multiline arguments safely and `windows-command.ts` refuses them.
 */

import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PASS_GUARD_ENV, refusalForArgv } from "./drive-pass-guard.ts";
import { swallow } from "./errors.ts";
import { gitIdentityEnv } from "./git-env.ts";
import { isRecord } from "./guards.ts";

/** Environment variable naming the active pass's shim directory. */
export const PASS_GUARD_SHIM_DIR_ENV = "JIG_DRIVE_PASS_SHIM_DIR";

const GUARDED_TOOLS = [
  { name: "git", trigger: "push|merge|pull|alias.*" },
  { name: "gh", trigger: "merge|api" },
  { name: "glab", trigger: "merge" },
  { name: "hub", trigger: "push|merge|pull|alias.*" },
] as const;

type GuardedTool = (typeof GUARDED_TOOLS)[number]["name"];

interface ShimConfig {
  shimDir: string;
  drivenCommonDir: string | null;
  drivenWorktree: string | null;
  drivenRemotes: string[];
}

export interface InstalledPassGuardShims {
  env: Record<string, string | undefined>;
  shimDir: string | null;
  cleanup: () => void;
}

const GIT_PREFIX_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

const GIT_PUSH_OPTIONS_WITH_VALUE = new Set([
  "--repo",
  "-o",
  "--push-option",
  "--receive-pack",
  "--exec",
  "--signed",
  "--force-with-lease",
  "--recurse-submodules",
  "--negotiation-tip",
]);

function pathEnvKey(env: Record<string, string | undefined>): string {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") return key;
  }
  return "PATH";
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function normalizePathEntry(entry: string): string {
  return safeRealpath(entry.replace(/[\\/]+$/, "") || entry);
}

function sameDir(left: string, right: string): boolean {
  const a = normalizePathEntry(left);
  const b = normalizePathEntry(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function stripDirFromPath(pathValue: string, dirToRemove: string): string {
  return pathValue
    .split(delimiter)
    .filter((entry) => entry !== "" && !sameDir(entry, dirToRemove))
    .join(delimiter);
}

/**
 * Return a copy of `env` without the pass-guard shim directory on `PATH`.
 * Used by `guarded-push.ts` and `start-merge.ts` for their own authorized
 * `git push` / `git merge` calls, and so by a `base-sync.ts` base merge
 * through `prepared-merge.ts`'s call into `start-merge.ts`.
 */
export function withoutPassGuardShim(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const shimDir = env[PASS_GUARD_SHIM_DIR_ENV];
  if (typeof shimDir !== "string" || shimDir === "") return { ...env };
  const next: Record<string, string | undefined> = { ...env };
  delete next[PASS_GUARD_SHIM_DIR_ENV];
  const key = pathEnvKey(next);
  const current = next[key];
  if (typeof current === "string") {
    next[key] = stripDirFromPath(current, shimDir);
  }
  return next;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isExecutableFile(path: string): boolean {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  return process.platform === "win32" || (stat.mode & 0o111) !== 0;
}

function findRealBinary(
  tool: string,
  env: Record<string, string | undefined>,
  skipDir: string | null,
): string | null {
  const pathValue = env[pathEnvKey(env)] ?? "";
  for (const rawEntry of pathValue.split(delimiter)) {
    const dir = rawEntry === "" ? "." : rawEntry;
    if (skipDir !== null && sameDir(dir, skipDir)) continue;
    const candidate = join(dir, tool);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function noop(): void {
  // No shim directory was installed, so nothing needs cleanup.
}

function runGitProbe(
  realGit: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): { ok: boolean; stdout: string } {
  const result = Bun.spawnSync([realGit, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 5000,
  });
  return {
    ok: result.exitCode === 0,
    stdout: result.stdout.toString("utf8"),
  };
}

function localPathFromUrl(url: string, cwd: string): string | null {
  const trimmed = url.trim();
  if (trimmed === "") return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return safeRealpath(fileURLToPath(trimmed));
    } catch (error) {
      swallow(
        error,
        "a file:// remote URL could not be resolved to a local path",
      );
      return null;
    }
  }
  // Reject URL schemes (`https://`, `ssh://`, `git://`, ...) and SCP syntax (`host:path`).
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) return null;
  if (/^[^/\\]+:/.test(trimmed)) return null;
  return safeRealpath(resolve(cwd, trimmed));
}

function readDrivenRepoInfo(
  realGit: string | null,
  worktree: string,
  env: Record<string, string | undefined>,
): Pick<ShimConfig, "drivenCommonDir" | "drivenWorktree" | "drivenRemotes"> {
  if (realGit === null) {
    return { drivenCommonDir: null, drivenWorktree: null, drivenRemotes: [] };
  }
  const clean = gitIdentityEnv(env);
  const common = runGitProbe(
    realGit,
    ["rev-parse", "--git-common-dir"],
    worktree,
    clean,
  );
  if (!common.ok) {
    return { drivenCommonDir: null, drivenWorktree: null, drivenRemotes: [] };
  }
  const rawCommon = common.stdout.trim();
  if (rawCommon === "") {
    return { drivenCommonDir: null, drivenWorktree: null, drivenRemotes: [] };
  }
  const drivenCommonDir = safeRealpath(resolve(worktree, rawCommon));
  const drivenWorktree = safeRealpath(worktree);
  const drivenRemotes = collectRemoteTargets(realGit, [], worktree, clean);
  return { drivenCommonDir, drivenWorktree, drivenRemotes };
}

function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function collectRemoteTargets(
  realGit: string,
  prefixArgs: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): string[] {
  const list = runGitProbe(realGit, [...prefixArgs, "remote"], cwd, env);
  if (!list.ok) return [];
  const targets = new Set<string>();
  for (const remote of nonEmptyLines(list.stdout)) {
    const urls = runGitProbe(
      realGit,
      [...prefixArgs, "remote", "get-url", "--push", "--all", remote],
      cwd,
      env,
    );
    if (!urls.ok) continue;
    for (const trimmed of nonEmptyLines(urls.stdout)) {
      targets.add(localPathFromUrl(trimmed, cwd) ?? trimmed);
    }
  }
  return [...targets];
}

function posixShimScript(
  tool: GuardedTool,
  trigger: string,
  bunPath: string,
  bunfigPath: string,
  shimScript: string,
  configPath: string,
  shimDir: string,
): string {
  const qBun = shellQuote(bunPath);
  const qConfig = shellQuote(`--config=${bunfigPath}`);
  const qShim = shellQuote(shimScript);
  const qCfgFile = shellQuote(configPath);
  const qDir = shellQuote(shimDir);
  return [
    "#!/bin/sh",
    `# Jig drive-pass process-boundary guard shim for ${tool}.`,
    "guard=0",
    'for arg in "$@"; do',
    '  case "$arg" in',
    `    ${trigger}) guard=1; break ;;`,
    "  esac",
    "done",
    'if [ "$guard" = "1" ]; then',
    `  exec ${qBun} --no-env-file ${qConfig} ${qShim} ${qCfgFile} ${tool} "$@"`,
    "fi",
    `shim_dir=${qDir}`,
    "set -f",
    "old_ifs=$IFS",
    "IFS=:",
    "for dir in $PATH; do",
    '  [ -z "$dir" ] && dir="."',
    `  [ "\${dir%/}" = "$shim_dir" ] && continue`,
    `  if [ -f "$dir/${tool}" ] && [ -x "$dir/${tool}" ]; then`,
    "    IFS=$old_ifs",
    "    set +f",
    `    exec "$dir/${tool}" "$@"`,
    "  fi",
    "done",
    "IFS=$old_ifs",
    "set +f",
    `printf '%s: command not found\\n' '${tool}' >&2`,
    "exit 127",
    "",
  ].join("\n");
}

/**
 * Create the per-pass shim directory and write its config and wrapper
 * scripts; throws on any filesystem failure after removing the partial
 * directory it created.
 */
function writeShimDirectory(
  baseEnv: Record<string, string | undefined>,
  cwd: string,
  existingShimDir: string | null,
  bunPath: string,
  shimEntrypoint: string,
): string {
  const shimDir = safeRealpath(mkdtempSync(join(tmpdir(), "jig-pass-guard-")));
  try {
    chmodSync(shimDir, 0o700);
    const bunfigPath = join(shimDir, "bunfig.toml");
    const configPath = join(shimDir, "config.json");
    writeFileSync(bunfigPath, "", "utf8");

    const realGit = findRealBinary("git", baseEnv, existingShimDir);
    const worktree = baseEnv.DRIVE_PR_WORKTREE || cwd;
    const repoInfo = readDrivenRepoInfo(realGit, worktree, baseEnv);
    const config: ShimConfig = { shimDir, ...repoInfo };
    writeFileSync(configPath, `${JSON.stringify(config)}\n`, "utf8");

    for (const { name, trigger } of GUARDED_TOOLS) {
      if (findRealBinary(name, baseEnv, existingShimDir) === null) continue;
      const target = join(shimDir, name);
      writeFileSync(
        target,
        posixShimScript(
          name,
          trigger,
          bunPath,
          bunfigPath,
          shimEntrypoint,
          configPath,
          shimDir,
        ),
        "utf8",
      );
      chmodSync(target, 0o755);
    }
    return shimDir;
  } catch (error) {
    try {
      rmSync(shimDir, { recursive: true, force: true });
    } catch {
      // Best-effort removal of a partially installed shim directory.
    }
    throw error;
  }
}

/**
 * Create a per-pass POSIX `PATH` shim directory guarding `git`, `gh`, `glab`,
 * and `hub` for any pass spawned with `JIG_DRIVE_PASS_GUARD=1`.
 *
 * Returns a no-op outside guarded drive passes and on native Windows. When
 * the shims cannot be installed — a runtime path the shim script cannot
 * embed, or a filesystem failure — the pass still runs with the shims
 * disabled and the reason is written to stderr; the pre-tool hook, where
 * the runtime loads one, stays armed either way.
 */
export function installPassGuardShims(
  baseEnv: Record<string, string | undefined>,
  cwd: string,
): InstalledPassGuardShims {
  if (process.platform === "win32" || baseEnv[PASS_GUARD_ENV] !== "1") {
    return { env: baseEnv, shimDir: null, cleanup: noop };
  }
  const degrade = (reason: string): InstalledPassGuardShims => {
    process.stderr.write(
      `drive pass guard: ${reason}; the pass runs with the process-boundary PATH shims disabled\n`,
    );
    return { env: baseEnv, shimDir: null, cleanup: noop };
  };
  const bunPath = process.execPath;
  const shimEntrypoint = resolve(import.meta.filename);
  if (/[\r\n\0]/.test(bunPath) || /[\r\n\0]/.test(shimEntrypoint)) {
    return degrade(
      "the runtime path cannot be embedded in a shim script (it contains a newline or NUL byte)",
    );
  }
  const existingShimDir = baseEnv[PASS_GUARD_SHIM_DIR_ENV] ?? null;
  let shimDir: string | null = null;
  try {
    shimDir = writeShimDirectory(
      baseEnv,
      cwd,
      existingShimDir,
      bunPath,
      shimEntrypoint,
    );
  } catch (error) {
    // writeShimDirectory removed its own partial directory, so nothing leaks:
    // degrade to the unshimmed environment, with the reason told.
    swallow(error, "installing the pass-guard shims failed");
    const message = error instanceof Error ? error.message : String(error);
    return degrade(`installing the PATH shims failed (${message})`);
  }

  // Every installation failure returned through degrade(), so the directory
  // exists from here on; a const so the cleanup closure sees a string.
  const installedDir: string = shimDir;

  const key = pathEnvKey(baseEnv);
  const existingPath = baseEnv[key] ?? "";
  const cleanedPath =
    existingShimDir === null
      ? existingPath
      : stripDirFromPath(existingPath, existingShimDir);
  const nextPath =
    cleanedPath === ""
      ? installedDir
      : `${installedDir}${delimiter}${cleanedPath}`;

  let removed = false;
  const cleanup = () => {
    if (removed) return;
    removed = true;
    try {
      rmSync(installedDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of a temporary directory.
    }
  };

  return {
    env: {
      ...baseEnv,
      [key]: nextPath,
      [PASS_GUARD_SHIM_DIR_ENV]: installedDir,
    },
    shimDir: installedDir,
    cleanup,
  };
}

function parseGitCommand(args: string[]): {
  prefixArgs: string[];
  subcommand: string;
  subArgs: string[];
  effectiveCwd: string;
} {
  let index = 0;
  let effectiveCwd = process.cwd();
  while (index < args.length && (args[index] ?? "").startsWith("-")) {
    const arg = args[index] ?? "";
    if (arg === "-C" && index + 1 < args.length) {
      effectiveCwd = resolve(effectiveCwd, args[index + 1] ?? "");
      index += 2;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      effectiveCwd = resolve(effectiveCwd, arg.slice(2));
      index += 1;
      continue;
    }
    index += GIT_PREFIX_OPTIONS_WITH_VALUE.has(arg) ? 2 : 1;
  }
  return {
    prefixArgs: args.slice(0, index),
    subcommand: args[index] ?? "",
    subArgs: args.slice(index + 1),
    effectiveCwd,
  };
}

function isSameOrNested(pathA: string, pathB: string): boolean {
  const a = normalizePathEntry(pathA);
  const b = normalizePathEntry(pathB);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function stepPushOption(
  subArgs: string[],
  index: number,
  explicit: string[],
): { nextIndex: number; allRemotes: boolean } {
  const arg = subArgs[index] ?? "";
  if (arg === "--all" || arg === "--mirror") {
    return { nextIndex: index + 1, allRemotes: true };
  }
  if (arg.startsWith("--repo=")) {
    explicit.push(arg.slice("--repo=".length));
    return { nextIndex: index + 1, allRemotes: false };
  }
  if (arg === "--repo" && index + 1 < subArgs.length) {
    explicit.push(subArgs[index + 1] ?? "");
    return { nextIndex: index + 2, allRemotes: false };
  }
  const step = GIT_PUSH_OPTIONS_WITH_VALUE.has(arg) ? 2 : 1;
  return { nextIndex: index + step, allRemotes: false };
}

function parsePushTargets(subArgs: string[]): {
  allRemotes: boolean;
  explicit: string[];
} {
  let allRemotes = false;
  const explicit: string[] = [];
  let sawFirstPositional = false;
  let afterDoubleDash = false;
  for (let i = 0; i < subArgs.length; ) {
    const arg = subArgs[i] ?? "";
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      i++;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-")) {
      const step = stepPushOption(subArgs, i, explicit);
      allRemotes ||= step.allRemotes;
      i = step.nextIndex;
      continue;
    }
    if (!sawFirstPositional) {
      sawFirstPositional = true;
      explicit.push(arg);
    }
    i++;
  }
  return { allRemotes, explicit };
}

function remotePushUrls(
  realGit: string,
  prefixArgs: string[],
  remote: string,
): string[] | null {
  const result = runGitProbe(
    realGit,
    [...prefixArgs, "remote", "get-url", "--push", "--all", remote],
    process.cwd(),
    process.env,
  );
  return result.ok ? nonEmptyLines(result.stdout) : null;
}

function allRemotePushUrls(
  realGit: string,
  prefixArgs: string[],
): string[] | null {
  const list = runGitProbe(
    realGit,
    [...prefixArgs, "remote"],
    process.cwd(),
    process.env,
  );
  if (!list.ok) return null;
  const remotes = nonEmptyLines(list.stdout);
  if (remotes.length === 0) return null;
  const urls: string[] = [];
  for (const remote of remotes) {
    const remoteUrls = remotePushUrls(realGit, prefixArgs, remote);
    if (remoteUrls === null) return null;
    urls.push(...remoteUrls);
  }
  return urls.length > 0 ? urls : null;
}

function resolvePushUrls(
  realGit: string,
  prefixArgs: string[],
  subArgs: string[],
): string[] | null {
  const { allRemotes, explicit } = parsePushTargets(subArgs);
  if (allRemotes || explicit.length === 0) {
    return allRemotePushUrls(realGit, prefixArgs);
  }
  const urls = explicit.flatMap((target) => {
    const resolved = remotePushUrls(realGit, prefixArgs, target);
    return resolved?.length ? resolved : [target];
  });
  return urls.length > 0 ? urls : null;
}

function isSafeScratchDestination(
  url: string,
  effectiveCwd: string,
  config: ShimConfig,
): boolean {
  const localPath = localPathFromUrl(url, effectiveCwd);
  if (localPath === null || config.drivenCommonDir === null) return false;
  if (isSameOrNested(localPath, config.drivenCommonDir)) return false;
  if (
    config.drivenWorktree !== null &&
    isSameOrNested(localPath, config.drivenWorktree)
  ) {
    return false;
  }
  return !config.drivenRemotes.some((remote) => sameDir(localPath, remote));
}

function resolveTargetCommonDir(
  realGit: string,
  prefixArgs: string[],
  effectiveCwd: string,
): string | null {
  const common = runGitProbe(
    realGit,
    [...prefixArgs, "rev-parse", "--git-common-dir"],
    process.cwd(),
    process.env,
  );
  const rawCommon = common.ok ? common.stdout.trim() : "";
  return rawCommon === ""
    ? null
    : safeRealpath(resolve(effectiveCwd, rawCommon));
}

/**
 * Permit `git merge` and local-only `git push` inside an isolated scratch
 * repository (such as a unit test's temporary repo) that is neither the
 * driven repository nor pushing to a network or driven-repository remote.
 */
function isIsolatedScratchGitOp(
  realGit: string,
  args: string[],
  config: ShimConfig,
): boolean {
  if (config.drivenCommonDir === null) return false;
  const { prefixArgs, subcommand, subArgs, effectiveCwd } =
    parseGitCommand(args);
  const targetCommonDir = resolveTargetCommonDir(
    realGit,
    prefixArgs,
    effectiveCwd,
  );
  if (
    targetCommonDir === null ||
    sameDir(targetCommonDir, config.drivenCommonDir)
  ) {
    return false;
  }
  if (subcommand === "merge" || subcommand === "pull") return true;
  if (subcommand !== "push") return false;
  const urls = resolvePushUrls(realGit, prefixArgs, subArgs);
  return (
    urls?.every((url) => isSafeScratchDestination(url, effectiveCwd, config)) ??
    false
  );
}

function readConfig(path: string): ShimConfig | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      !isRecord(parsed) ||
      typeof parsed.shimDir !== "string" ||
      (parsed.drivenCommonDir !== null &&
        typeof parsed.drivenCommonDir !== "string") ||
      (parsed.drivenWorktree !== null &&
        typeof parsed.drivenWorktree !== "string") ||
      !Array.isArray(parsed.drivenRemotes) ||
      !parsed.drivenRemotes.every((item) => typeof item === "string")
    ) {
      return null;
    }
    return {
      shimDir: parsed.shimDir,
      drivenCommonDir: parsed.drivenCommonDir,
      drivenWorktree: parsed.drivenWorktree,
      drivenRemotes: parsed.drivenRemotes,
    };
  } catch (error) {
    swallow(error, "the pass-guard shim configuration could not be parsed");
    return null;
  }
}

/**
 * The shell-convention exit status for a signal name, so a caller can tell a
 * killed child from an ordinary failure; an unmapped signal still reads as
 * "killed by a signal" (128) rather than as success or failure.
 */
const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGSEGV: 11,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
};

function forwardToReal(realBinary: string, args: string[]): number {
  const result = Bun.spawnSync([realBinary, ...args], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: process.env,
  });
  if (result.exitCode !== null) return result.exitCode;
  const signal = result.signalCode;
  if (signal != null) return 128 + (SIGNAL_NUMBERS[signal] ?? 0);
  return 1;
}

function runShimMain(argv: string[]): number {
  const [configPath = "", tool = "", ...args] = argv;
  const config = configPath === "" ? null : readConfig(configPath);
  if (config === null || tool === "") {
    process.stderr.write(
      "drive pass guard: refusing a guarded command because its shim configuration could not be read\n",
    );
    return 2;
  }
  const realBinary = findRealBinary(tool, process.env, config.shimDir);
  if (realBinary === null) {
    process.stderr.write(`${tool}: command not found\n`);
    return 127;
  }
  const refusal = refusalForArgv([tool, ...args], { [PASS_GUARD_ENV]: "1" });
  if (refusal !== null) {
    if (tool === "git" && isIsolatedScratchGitOp(realBinary, args, config)) {
      return forwardToReal(realBinary, args);
    }
    process.stderr.write(`${refusal}\n`);
    return 2;
  }
  return forwardToReal(realBinary, args);
}

if (import.meta.main) {
  process.exitCode = runShimMain(process.argv.slice(2));
}
