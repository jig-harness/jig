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
 *
 * A shim forwards to the binary that follows its own directory on `PATH`,
 * never to an earlier entry: a wrapper ahead of the shim that calls the
 * git it resolved under a pass calls the shim, and searching from the start
 * would hand the call back to that wrapper, one more waiting process per
 * round until the host is out of memory. A nesting limit stops any cycle the
 * `PATH` order cannot break.
 * `guarded-push.ts` and `start-merge.ts` make their own authorized `git`
 * calls by invoking the real binary `realBinaryForAuthorizedCall` resolves —
 * absolutely, so that one call bypasses the shims while its hooks and
 * helpers still resolve `git` through them; a `base-sync.ts` base merge
 * reaches that same merge through `prepared-merge.ts`, which calls
 * `start-merge.ts`. A person's own session never receives a shim directory.
 *
 * Installing the shims is load-bearing: `installPassGuardShims` refuses
 * rather than degrades, and `runRoundPass` does not spawn the pass without
 * them.
 *
 * Native Windows installs no wrapper scripts: batch `.cmd` wrappers cannot
 * forward multiline arguments safely and `windows-command.ts` refuses them.
 * The recorded identity is written on every platform all the same, so the
 * exempt entries bind to it there too.
 */

import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runningCompiled } from "../../../../plugin/shared/bun-child.ts";
import { skillArgv } from "../../../../plugin/shared/skill-program.ts";
import {
  readRequestDocument,
  type StdinReader,
} from "../../../../plugin/shared/drive-pass-graphql.ts";
import {
  PASS_GUARD_ENV,
  refusalForArgv,
} from "../../../../plugin/shared/drive-pass-guard.ts";
import {
  isSameOrNested,
  nonEmptyLines,
  normalizePathEntry,
  parseGitCommand,
  prepareChildLaunch,
  resolvePushUrls,
  runGitProbe,
  safeRealpath,
} from "./drive-pass-shim-git.ts";
import {
  errnoCode,
  JigError,
  swallow,
} from "../../../../plugin/shared/errors.ts";
import {
  gitAliasCapableConfigEnv,
  gitIdentityEnv,
} from "../../../../plugin/shared/git-env.ts";
import { isRecord } from "../../../../plugin/shared/guards.ts";
import { resolveWindowsCommand } from "../../../../plugin/shared/windows-command.ts";

/** Environment variable naming the active pass's shim directory. */
export const PASS_GUARD_SHIM_DIR_ENV = "JIG_DRIVE_PASS_SHIM_DIR";

/** How many shim calls enclose this process; each shim counts itself in. */
const SHIM_DEPTH_ENV = "JIG_DRIVE_PASS_SHIM_DEPTH";

/**
 * The most shim calls one chain of processes may nest. Hooks and aliases that
 * call git from within git nest a few deep; only a forwarding cycle reaches
 * this.
 */
const MAX_SHIM_DEPTH = 32;

const GUARDED_TOOLS = [
  {
    name: "git",
    trigger: gitAliasTrigger(),
    /** Whether an environment-carried git configuration can expand its
     * subcommand into an alias (`git`, and `hub` forwarding to git). */
    envConfigExpandsSubcommand: true,
  },
  { name: "gh", trigger: "merge|api", envConfigExpandsSubcommand: false },
  { name: "glab", trigger: "merge", envConfigExpandsSubcommand: false },
  {
    name: "hub",
    trigger: gitAliasTrigger(),
    envConfigExpandsSubcommand: true,
  },
] as const;

/**
 * The shell `case` pattern a POSIX shell matches case-sensitively, while git
 * folds the case of `alias.*` configuration keys (`Alias.p=push` is a valid
 * inline alias): every letter of the section name becomes a bracket class so
 * the fast path forwards any casing of an alias key into the module instead
 * of running it as a real command.
 */
function caseFoldedGlob(word: string): string {
  return [...word]
    .map((ch) => `[${ch.toLowerCase()}${ch.toUpperCase()}]`)
    .join("");
}

function gitAliasTrigger(): string {
  const alias = caseFoldedGlob("alias");
  return `push|merge|pull|${alias}.*|-c${alias}.*|--config-env=${alias}.*`;
}

type GuardedTool = (typeof GUARDED_TOOLS)[number]["name"];

export interface ShimConfig {
  shimDir: string;
  drivenCommonDir: string | null;
  drivenWorktree: string | null;
  /**
   * The pull request the driver drives, as the driver's own environment
   * names it at install time (`$DRIVE_PR_TARGET`): recorded identity for
   * the exempt entries to bind to, so the pass's rewritable environment
   * cannot substitute another. A pass that rewrites the record's own file
   * is the same operating-system user, which no check here can refuse
   * (an accepted same-user bypass). Null when the install-time
   * environment named none.
   */
  drivenPr: string | null;
  drivenRemotes: string[];
  /**
   * The OS temporary directory as the install-time process resolves it: the
   * only root a positively identified scratch repository may live in.
   */
  tempRoot: string | null;
}

/**
 * The pass-guard identity directory the caller may spawn a pass with, or why
 * none can be: a guarded POSIX pass that cannot install the `PATH` shims is
 * never spawned with the boundary silently disabled — `runRoundPass` fails
 * the round with the reason instead (`ok: false`). The non-guarded no-op
 * result (`shimDir: null`) is unchanged: there the guard never arms. On
 * native Windows no shims can be installed, so the directory holds the
 * recorded identity without wrapper scripts (`shimDir` names it there too):
 * the exempt entries bind to the same record on every platform.
 */
export type InstalledPassGuardShims =
  | {
      ok: true;
      env: Record<string, string | undefined>;
      shimDir: string | null;
      cleanup: () => void;
    }
  | { ok: false; reason: string };

function pathEnvKey(env: Record<string, string | undefined>): string {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") return key;
  }
  return "PATH";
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
 * The absolute path of the real `name` binary for an authorized pass-side
 * git call (`guarded-push.ts`'s push, `start-merge.ts`'s base merge).
 * Invoking the real binary by absolute path exempts exactly ONE invocation
 * from the `PATH` shims — the shim directory stays on the child's `PATH`, so
 * everything the authorized git itself launches (a pre-push or merge hook, a
 * credential helper, anything they spawn) still resolves `git` through the
 * shims and stays refused. Null when no shim directory is active or no real
 * binary is on `PATH`; the caller falls back to plain `name` there, exactly
 * as a person's session does (it carries no shim directory).
 */
export function realBinaryForAuthorizedCall(
  name: string,
  env: Record<string, string | undefined>,
  probeFs: PathProbeFs = DEFAULT_PATH_PROBE_FS,
): string | null {
  const shimDir = env[PASS_GUARD_SHIM_DIR_ENV];
  if (typeof shimDir !== "string" || shimDir === "") return null;
  return findRealBinary(name, env, shimDir, probeFs);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Expected PATH misses: not found, no permission/not executable, not a directory, symlink loop. Other FS errors fail closed. */
const EXPECTED_PATH_MISS_CODES = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ENOTDIR",
  "ELOOP",
]);

export interface PathProbeFs {
  statSync: (path: string) => { isFile(): boolean; mode: number } | undefined;
  accessSync: (path: string, mode?: number) => void;
}

const DEFAULT_PATH_PROBE_FS: PathProbeFs = {
  statSync: (path) => statSync(path, { throwIfNoEntry: false }),
  accessSync,
};

function isExecutableFile(
  tool: string,
  path: string,
  probeFs: PathProbeFs = DEFAULT_PATH_PROBE_FS,
): boolean {
  try {
    const stat = probeFs.statSync(path);
    if (!stat?.isFile()) return false;
    if (process.platform === "win32") return true;
    if ((stat.mode & 0o111) === 0) return false;
    probeFs.accessSync(path, fsConstants.X_OK);
    return true;
  } catch (error) {
    const code = errnoCode(error);
    if (code !== undefined && EXPECTED_PATH_MISS_CODES.has(code)) {
      swallow(
        error,
        `PATH binary lookup skips expected miss (${code}) for ${tool} at ${path}`,
      );
      return false;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new JigError(
      "path-lookup-failed",
      `cannot inspect ${tool} at ${path}: ${detail}`,
      { cause: error },
    );
  }
}

/**
 * The absolute path of the real `tool` binary outside the shim directory, or
 * null when the platform's own search finds none. A Windows installation
 * exposes `git.exe` through `PATH` and `PATHEXT`, so the name is resolved
 * there the way native spawning resolves it, not as the bare file name a
 * POSIX host uses.
 */
function findRealBinary(
  tool: string,
  env: Record<string, string | undefined>,
  skipDir: string | null,
  probeFs: PathProbeFs = DEFAULT_PATH_PROBE_FS,
): string | null {
  if (process.platform === "win32") {
    const resolved = resolveWindowsCommand(tool, {
      cwd: process.cwd(),
      env,
      isFile: (candidate) =>
        isExecutableFile(tool, candidate, probeFs) &&
        (skipDir === null || !sameDir(dirname(candidate), skipDir)),
    });
    return resolved === tool ? null : resolved;
  }
  const pathValue = env[pathEnvKey(env)] ?? "";
  for (const rawEntry of pathValue.split(delimiter)) {
    const dir = rawEntry === "" ? "." : rawEntry;
    if (skipDir !== null && sameDir(dir, skipDir)) continue;
    // Absolute, so the spawn never searches PATH again for a bare name.
    const candidate = resolve(dir, tool);
    if (isExecutableFile(tool, candidate, probeFs)) return candidate;
  }
  return null;
}

/**
 * The `tool` binary the shim in `shimDir` forwards to: the first one after that
 * directory on `PATH`, or the first anywhere on it when the directory is not
 * listed.
 */
function findForwardTarget(
  tool: string,
  env: Record<string, string | undefined>,
  shimDir: string,
): string | null {
  const key = pathEnvKey(env);
  const entries = (env[key] ?? "").split(delimiter);
  const own = entries.findIndex((dir) => dir !== "" && sameDir(dir, shimDir));
  if (own === -1) return findRealBinary(tool, env, shimDir);
  const after = entries.slice(own + 1);
  // An empty list would read as one empty entry, the working directory.
  if (after.length === 0) return null;
  return findRealBinary(
    tool,
    { ...env, [key]: after.join(delimiter) },
    shimDir,
  );
}

function noop(): void {
  // No shim directory was installed, so nothing needs cleanup.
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
): Pick<
  ShimConfig,
  "drivenCommonDir" | "drivenWorktree" | "drivenPr" | "drivenRemotes"
> {
  const drivenPr = env.DRIVE_PR_TARGET ?? "";
  if (realGit === null) {
    return {
      drivenCommonDir: null,
      drivenWorktree: null,
      drivenPr: drivenPr === "" ? null : drivenPr,
      drivenRemotes: [],
    };
  }
  const clean = gitIdentityEnv(env);
  const common = runGitProbe(
    realGit,
    ["rev-parse", "--git-common-dir"],
    worktree,
    clean,
  );
  if (!common.ok) {
    return {
      drivenCommonDir: null,
      drivenWorktree: null,
      drivenPr: drivenPr === "" ? null : drivenPr,
      drivenRemotes: [],
    };
  }
  const rawCommon = common.stdout.trim();
  if (rawCommon === "") {
    return {
      drivenCommonDir: null,
      drivenWorktree: null,
      drivenPr: drivenPr === "" ? null : drivenPr,
      drivenRemotes: [],
    };
  }
  const drivenCommonDir = safeRealpath(resolve(worktree, rawCommon));
  const drivenWorktree = safeRealpath(worktree);
  const drivenRemotes = collectRemoteTargets(realGit, [], worktree, clean);
  if (drivenRemotes === null) {
    // The driven remote set could not be established, so the scratch-push
    // exception cannot rule out a driven remote: refuse it, as for an
    // unidentified repository.
    return {
      drivenCommonDir: null,
      drivenWorktree: null,
      drivenPr: drivenPr === "" ? null : drivenPr,
      drivenRemotes: [],
    };
  }
  return {
    drivenCommonDir,
    drivenWorktree,
    drivenPr: drivenPr === "" ? null : drivenPr,
    drivenRemotes,
  };
}

function collectRemoteTargets(
  realGit: string,
  prefixArgs: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): string[] | null {
  const list = runGitProbe(realGit, [...prefixArgs, "remote"], cwd, env);
  if (!list.ok) return null;
  const targets = new Set<string>();
  for (const remote of nonEmptyLines(list.stdout)) {
    const urls = runGitProbe(
      realGit,
      [...prefixArgs, "remote", "get-url", "--push", "--all", remote],
      cwd,
      env,
    );
    if (!urls.ok) return null;
    for (const trimmed of nonEmptyLines(urls.stdout)) {
      targets.add(localPathFromUrl(trimmed, cwd) ?? trimmed);
    }
  }
  return [...targets];
}

function posixShimScript(
  tool: GuardedTool,
  trigger: string,
  envConfigExpandsSubcommand: boolean,
  guard: readonly string[],
  configPath: string,
  shimDir: string,
): string {
  const qGuard = guard.map(shellQuote).join(" ");
  const qCfgFile = shellQuote(configPath);
  const qDir = shellQuote(shimDir);
  return [
    "#!/bin/sh",
    `# Jig drive-pass process-boundary guard shim for ${tool}.`,
    `depth=\${${SHIM_DEPTH_ENV}:-0}`,
    "case $depth in *[!0-9]*|0?*) depth=0 ;; esac",
    `if [ "$depth" -ge ${MAX_SHIM_DEPTH} ]; then`,
    `  printf '%s: drive pass guard: forwarding cycle after %s nested shim calls; a wrapper on PATH calls the shim back\\n' '${tool}' "$depth" >&2`,
    "  exit 126",
    "fi",
    `${SHIM_DEPTH_ENV}=$((depth + 1))`,
    `export ${SHIM_DEPTH_ENV}`,
    "guard=0",
    'for arg in "$@"; do',
    '  case "$arg" in',
    `    ${trigger}) guard=1; break ;;`,
    "  esac",
    "done",
    ...(envConfigExpandsSubcommand
      ? [
          "# A configuration source or content the environment itself supplies",
          "# can expand an ordinary-looking subcommand into a git alias, so the",
          "# module must inspect the invocation; argv alone cannot tell.",
          `case "\${GIT_CONFIG_COUNT:-}\${GIT_CONFIG_PARAMETERS:-}\${GIT_CONFIG:-}\${GIT_CONFIG_GLOBAL:-}\${GIT_CONFIG_SYSTEM:-}" in`,
          '  "") ;;',
          "  *) guard=1 ;;",
          "esac",
        ]
      : []),
    'if [ "$guard" = "1" ]; then',
    `  exec ${qGuard} ${qCfgFile} ${tool} "$@"`,
    "fi",
    `shim_dir=${qDir}`,
    "# Search only what follows this directory on PATH, when it is listed.",
    "# Directories are compared by identity (-ef), so a symlinked or",
    '# differently spelled entry still counts. "$PATH:" keeps a trailing',
    "# empty entry, which field splitting would otherwise drop.",
    "past=1",
    "set -f",
    "old_ifs=$IFS",
    "IFS=:",
    "for dir in $PATH:; do",
    '  [ -z "$dir" ] && dir="."',
    '  if [ "$dir" -ef "$shim_dir" ]; then past=0; break; fi',
    "done",
    "for dir in $PATH:; do",
    '  [ -z "$dir" ] && dir="."',
    '  if [ "$dir" -ef "$shim_dir" ]; then past=1; continue; fi',
    '  [ "$past" = 1 ] || continue',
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

/** The command that runs this module on one guarded call: the harness's own entry where the module is inside a compiled program. */
const guardArgv = (bunfigPath: string): string[] =>
  runningCompiled()
    ? skillArgv("drive-pr", "pass-guard")
    : [
        process.execPath,
        "--no-env-file",
        `--config=${bunfigPath}`,
        resolve(import.meta.filename),
      ];

/**
 * Create the per-pass shim directory and write its config and wrapper
 * scripts; throws on any filesystem failure after removing the partial
 * directory it created.
 */
function writeShimDirectory(
  baseEnv: Record<string, string | undefined>,
  cwd: string,
  existingShimDir: string | null,
  wraps: boolean,
  probeFs: PathProbeFs = DEFAULT_PATH_PROBE_FS,
): string {
  const shimDir = safeRealpath(mkdtempSync(join(tmpdir(), "jig-pass-guard-")));
  try {
    chmodSync(shimDir, 0o700);
    const bunfigPath = join(shimDir, "bunfig.toml");
    const configPath = join(shimDir, "config.json");

    const realGit = findRealBinary("git", baseEnv, existingShimDir, probeFs);
    const worktree = baseEnv.DRIVE_PR_WORKTREE || cwd;
    const repoInfo = readDrivenRepoInfo(realGit, worktree, baseEnv);
    // The temp root is resolved from the INSTALL-TIME environment — which
    // the pass cannot rewrite without also rewriting the shim's own config.
    const envTempDir = baseEnv.TMPDIR ?? "";
    const config: ShimConfig = {
      shimDir,
      tempRoot: safeRealpath(envTempDir === "" ? tmpdir() : envTempDir),
      ...repoInfo,
    };
    writeFileSync(configPath, `${JSON.stringify(config)}\n`, "utf8");

    // No wrapper scripts where none can be installed (native Windows):
    // the directory still holds the recorded identity, so the exempt
    // entries bind to it there as they do everywhere else.
    if (!wraps) return shimDir;
    writeFileSync(bunfigPath, "", "utf8");
    const guard = guardArgv(bunfigPath);
    for (const { name, trigger, envConfigExpandsSubcommand } of GUARDED_TOOLS) {
      if (findRealBinary(name, baseEnv, existingShimDir, probeFs) === null)
        continue;
      const target = join(shimDir, name);
      writeFileSync(
        target,
        posixShimScript(
          name,
          trigger,
          envConfigExpandsSubcommand,
          guard,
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
 * Create the per-pass pass-guard directory for any pass spawned with
 * `JIG_DRIVE_PASS_GUARD=1`: on POSIX hosts a `PATH` shim directory
 * guarding `git`, `gh`, `glab`, and `hub`, and on every platform the
 * recorded identity the exempt entries bind to.
 *
 * Returns the no-op result outside guarded drive passes. When the shims
 * cannot be installed — a runtime path the shim script cannot embed, or a
 * filesystem failure — the result is a refusal (`ok: false` with the
 * reason) and `runRoundPass` refuses to spawn the pass rather than start it
 * with the guard disarmed: no signal says whether the pass's runtime armed
 * a pre-tool hook, so a silent disarm cannot fall back to one. Native
 * Windows installs no shims (`windows-command.ts` refuses batch wrappers),
 * and there the directory holds the recorded identity alone: the exempt
 * merge keeps its binding on every platform, rather than refusing every
 * guarded base merge because POSIX shims cannot exist.
 */
export function installPassGuardShims(
  baseEnv: Record<string, string | undefined>,
  cwd: string,
  probeFs: PathProbeFs = DEFAULT_PATH_PROBE_FS,
): InstalledPassGuardShims {
  if (baseEnv[PASS_GUARD_ENV] !== "1") {
    return { ok: true, env: baseEnv, shimDir: null, cleanup: noop };
  }
  const refuse = (detail: string): InstalledPassGuardShims => ({
    ok: false,
    reason: `${detail}; a pass cannot run with the process-boundary guard disarmed`,
  });
  // Only a POSIX host installs wrapper scripts; every platform records
  // the identity.
  const wraps = process.platform !== "win32";
  if (wraps && /[\r\n\0]/.test(guardArgv("").join(""))) {
    return refuse(
      "the runtime path cannot be embedded in a shim script (it contains a newline or NUL byte)",
    );
  }
  const existingShimDir = baseEnv[PASS_GUARD_SHIM_DIR_ENV] ?? null;
  let shimDir: string | null = null;
  try {
    shimDir = writeShimDirectory(baseEnv, cwd, existingShimDir, wraps, probeFs);
  } catch (error) {
    // writeShimDirectory removed its own partial directory, so nothing leaks:
    // refuse to arm the pass, with the reason told.
    swallow(error, "installing the pass-guard shims failed");
    const message = error instanceof Error ? error.message : String(error);
    return refuse(`installing the PATH shims failed (${message})`);
  }

  // Every installation failure returned refuse(), so the directory exists
  // from here on; a const so the cleanup closure sees a string.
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
    ok: true,
    env: {
      ...baseEnv,
      // A host with no wrapper scripts keeps its own `PATH`: the
      // directory is the recorded identity alone, and putting it in front
      // of the real binaries would shadow nothing but answer nothing.
      ...(wraps ? { [key]: nextPath } : {}),
      [PASS_GUARD_SHIM_DIR_ENV]: installedDir,
    },
    shimDir: installedDir,
    cleanup,
  };
}

/** A positively identified scratch location: rooted inside the temp
 * directory the install-time process resolved, where a pass's own test
 * fixtures live and a person's real checkouts do not. Anything else —
 * another real checkout, a bare repo elsewhere — is not scratch, whatever
 * it is called. */
function isWithinTempRoot(path: string, config: ShimConfig): boolean {
  if (config.tempRoot === null) return false;
  const resolved = normalizePathEntry(path);
  const root = normalizePathEntry(config.tempRoot);
  return resolved === root || resolved.startsWith(`${root}/`);
}

function isSafeScratchDestination(
  url: string,
  effectiveCwd: string,
  config: ShimConfig,
): boolean {
  const localPath = localPathFromUrl(url, effectiveCwd);
  if (localPath === null || config.drivenCommonDir === null) return false;
  // Only a positively identified scratch destination may be written: a
  // local-looking path outside the temp root is some other repository.
  if (!isWithinTempRoot(localPath, config)) return false;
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
 * The working tree the invocation would write into, resolved under the
 * invocation's own prefix arguments, working directory and environment —
 * `--work-tree`, `GIT_WORK_TREE` and `core.worktree` all shape the answer,
 * so only git's own resolution establishes where the merge lands. Null when
 * git cannot name one (a bare repository, or an unreadable probe).
 */
function resolveTargetWorktree(
  realGit: string,
  prefixArgs: string[],
): string | null {
  const toplevel = runGitProbe(
    realGit,
    [...prefixArgs, "rev-parse", "--show-toplevel"],
    process.cwd(),
    process.env,
  );
  if (!toplevel.ok) return null;
  const raw = toplevel.stdout.trim();
  return raw === "" ? null : safeRealpath(raw);
}

function isScratchWorktree(worktree: string, config: ShimConfig): boolean {
  return (
    isWithinTempRoot(worktree, config) &&
    (config.drivenWorktree === null ||
      !isSameOrNested(worktree, config.drivenWorktree))
  );
}

function isBareTargetRepo(realGit: string, prefixArgs: string[]): boolean {
  const bare = runGitProbe(
    realGit,
    [...prefixArgs, "rev-parse", "--is-bare-repository"],
    process.cwd(),
    process.env,
  );
  return bare.ok && bare.stdout.trim() === "true";
}

/**
 * Permit `git merge` and local-only `git push` inside a positively
 * identified scratch repository (such as a unit test's temporary repo,
 * rooted inside the OS temp directory) that is neither the driven
 * repository nor pushing to a network or driven-repository remote.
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
  // Not every other repository is scratch: only one rooted inside the OS
  // temp directory is, so a pass cannot merge into or pull from some other
  // real checkout by pointing git at it.
  if (!isWithinTempRoot(targetCommonDir, config)) return false;
  if (subcommand === "merge" || subcommand === "pull") {
    // The common directory is not where a merge writes: the invocation's
    // effective working tree is. A scratch common directory with a
    // `--work-tree` outside the temp root — or a bare repository, whose
    // worktree probe cannot resolve — gets no exception, whatever the
    // common directory says.
    const targetWorktree = resolveTargetWorktree(realGit, prefixArgs);
    return targetWorktree !== null && isScratchWorktree(targetWorktree, config);
  }
  if (subcommand !== "push") return false;
  // A push with an effective working tree outside the temp root (e.g.
  // `--git-dir=/tmp/scratch/.git --work-tree=/real/checkout push ...`) is not
  // an isolated scratch repo either; only a scratch worktree or a positively
  // identified bare scratch repo qualifies.
  const targetWorktree = resolveTargetWorktree(realGit, prefixArgs);
  if (
    targetWorktree !== null
      ? !isScratchWorktree(targetWorktree, config)
      : !isBareTargetRepo(realGit, prefixArgs)
  ) {
    return false;
  }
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
      (parsed.drivenPr !== null && typeof parsed.drivenPr !== "string") ||
      !Array.isArray(parsed.drivenRemotes) ||
      !parsed.drivenRemotes.every((item) => typeof item === "string") ||
      (parsed.tempRoot !== null && typeof parsed.tempRoot !== "string")
    ) {
      return null;
    }
    return {
      shimDir: parsed.shimDir,
      drivenCommonDir: parsed.drivenCommonDir,
      drivenWorktree: parsed.drivenWorktree,
      drivenPr: parsed.drivenPr,
      drivenRemotes: parsed.drivenRemotes,
      tempRoot: parsed.tempRoot,
    };
  } catch (error) {
    swallow(error, "the pass-guard shim configuration could not be parsed");
    return null;
  }
}

/**
 * The configuration a pass-guard shim installation recorded: what the
 * install-time — driver-side — process resolved about the repository it
 * drives (worktree, common dir, remotes), the pull request the driver's own
 * environment named, and the temp root then in effect. The exempt entries a
 * pass may invoke (`start-merge.ts`) re-read this recorded identity instead
 * of trusting the pass's rewritable environment, so the pass's `$DRIVE_PR_*`
 * variables cannot substitute another. The record is a file the same
 * operating-system user can rewrite, so it is an accepted same-user
 * bypass rather than a boundary this check enforces; an unreadable
 * configuration is a refusal all the same, never a weaker check. Null when
 * the directory's configuration cannot be read.
 */
export function readPassGuardShimConfig(shimDir: string): ShimConfig | null {
  return readConfig(join(shimDir, "config.json"));
}

/**
 * The shell-convention exit status (`128 + signal`) for a signal name using
 * the host operating system's own signal numbers (`os.constants.signals`), so
 * macOS/BSD and Linux each report their native values; an unmapped signal
 * still reads as "killed by a signal" (128).
 */
export function signalExitCode(
  signal: string,
  signals: Record<string, number> = osConstants.signals,
): number {
  const num = Object.hasOwn(signals, signal) ? signals[signal] : undefined;
  return 128 + (typeof num === "number" ? num : 0);
}

function forwardToReal(
  realBinary: string,
  args: string[],
  input?: Uint8Array,
): number {
  let launch: ReturnType<typeof prepareChildLaunch>;
  try {
    launch = prepareChildLaunch(realBinary, args, process.cwd(), process.env);
  } catch (error) {
    swallow(error, "forwarding a guarded command failed");
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`drive pass guard: ${message}\n`);
    return 1;
  }
  const result = spawnSync(launch.command, launch.args, {
    stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"],
    ...(input === undefined ? {} : { input }),
    env: process.env,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
  if (result.status !== null) return result.status;
  if (result.signal !== null) return signalExitCode(result.signal);
  return 1;
}

/**
 * Why a git-like invocation whose environment supplies configuration is
 * refused: its subcommand may be an alias that very configuration defines
 * — `GIT_CONFIG_COUNT` with an `alias.*` pair is enough to expand an
 * ordinary-looking word into a push — so the guard resolves the word under
 * the invocation's own configuration and refuses any answer at all, the
 * same rule an inline `-c alias.*` spelling already gets. Git never expands
 * an alias over one of its own built-in commands, so a probe that resolves
 * to nothing proves the invocation safe, and a probe that cannot run at all
 * proves nothing.
 */
function envDefinedAliasRefusal(
  realGit: string,
  args: string[],
): string | null {
  if (!gitAliasCapableConfigEnv(process.env)) return null;
  const { prefixArgs, subcommand } = parseGitCommand(args);
  if (subcommand === "" || subcommand.startsWith("-")) return null;
  const probe = runGitProbe(
    realGit,
    [...prefixArgs, "config", "--get", `alias.${subcommand}`],
    process.cwd(),
    process.env,
  );
  if (probe.code === 1) return null; // no such alias: a builtin git never expands over
  if (probe.code !== 0) {
    return "drive pass guard: refusing a git command whose configuration the environment overrides and the guard could not inspect; run the literal subcommand with the default configuration files";
  }
  return `drive pass guard: refusing a git alias the invocation's own environment defines (alias.${subcommand}); run the literal subcommand instead`;
}

/** Only a GraphQL stdin request consumes input. Replay the inspected bytes. */
async function checkInvocation(tool: string, args: string[]) {
  let wantsInput = false;
  const check = (read: StdinReader) =>
    refusalForArgv([tool, ...args], { [PASS_GUARD_ENV]: "1" }, read);
  const refusal = check(() => {
    wantsInput = true;
    return null;
  });
  if (!wantsInput) return { refusal, input: undefined };
  const input = await readRequestDocument(Bun.stdin.stream());
  return { refusal: check(() => input?.toString("utf8") ?? null), input };
}

export async function runShimMain(argv: string[]): Promise<number> {
  const [configPath = "", tool = "", ...args] = argv;
  const config = configPath === "" ? null : readConfig(configPath);
  if (config === null || tool === "") {
    process.stderr.write(
      "drive pass guard: refusing a guarded command because its shim configuration could not be read\n",
    );
    return 2;
  }
  const realBinary = findForwardTarget(tool, process.env, config.shimDir);
  if (realBinary === null) {
    process.stderr.write(`${tool}: command not found\n`);
    return 127;
  }
  const { refusal, input } = await checkInvocation(tool, args);
  if (refusal !== null) {
    if (tool === "git" && isIsolatedScratchGitOp(realBinary, args, config)) {
      return forwardToReal(realBinary, args);
    }
    process.stderr.write(`${refusal}\n`);
    return 2;
  }
  if (tool === "git" || tool === "hub") {
    const aliasRefusal = envDefinedAliasRefusal(realBinary, args);
    if (aliasRefusal !== null) {
      process.stderr.write(`${aliasRefusal}\n`);
      return 2;
    }
  }
  return forwardToReal(realBinary, args, input);
}

if (import.meta.main) {
  process.exitCode = await runShimMain(process.argv.slice(2));
}
