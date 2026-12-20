/**
 * The entry point of the `jig` command on `PATH`. Installing the command
 * copies this file, with the trusted `bunfig.toml`, to a fixed place under the
 * state directory and points the command's script there, so the script names
 * no plugin release. Each run asks the agent tool which copy of the plugin is
 * installed now and runs that copy's `jig.ts` with the arguments after `--`;
 * a plugin update therefore reaches the command without a new install.
 *
 * It runs alone, from that copy with `released-copy.ts`: Bun's built-ins and
 * `node:` modules only. Copies written by earlier releases keep running, so
 * the startup file they name (`<plugin>/gc/bunfig.toml`) stays beside the one this
 * copy names (`<plugin>/runtime/bunfig.toml`).
 *
 *   bun --no-env-file --config=<dir>/bunfig.toml <dir>/launcher.ts \
 *     [--claude=<program>] [--codex=<program>] -- <arguments>
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, sep } from "node:path";
import {
  type LocalInstall,
  readClaudeLocalInstall,
  readClaudeLocalMarketplace,
  readCodexLocalMarketplace,
  type Refusal,
  verifyReleased,
} from "./released-copy.ts";

const PLUGIN_ID = "jig@jig";
/** The separators of this platform's paths: a backslash is a filename character on POSIX. */
const SEPARATORS = sep === "\\" ? /[\\/]/ : /\//;

/** A launch that cannot go on; the message says why and what to run. */
class LauncherError extends Error {
  override name = "LauncherError";
}

/** Where an install's plugin lives; in place when Claude Code loads it from a local folder. */
type Install = LocalInstall;

/** `version` as a field, left out when the tool names none. */
const reported = (version: unknown): { version?: string } =>
  typeof version === "string" && version ? { version } : {};

/** The user-scope install in `claude plugin list --json`. */
function claudeInstall(list: unknown): Install | null {
  const entry = Array.isArray(list)
    ? list.find(
        (plugin) => plugin?.id === PLUGIN_ID && plugin?.scope === "user",
      )
    : undefined;
  const inPlace =
    typeof entry?.readFromFolder === "string" && entry.readFromFolder !== "";
  const directory = inPlace ? entry.readFromFolder : entry?.installPath;
  return typeof directory === "string" && directory
    ? { directory, inPlace, ...reported(entry.version) }
    : null;
}

/** The plugin directory of the user-scope install in `claude plugin list --json`. */
export function claudePluginDirectory(list: unknown): string | null {
  return claudeInstall(list)?.directory ?? null;
}

/** The cache directory of the install in `codex plugin list --json`. */
export function codexPluginDirectory(
  list: unknown,
  codexHome = process.env.CODEX_HOME || join(homedir(), ".codex"),
): string | null {
  const installed = (list as { installed?: unknown })?.installed;
  if (!Array.isArray(installed)) return null;
  const version = installed.find(
    (plugin) => plugin?.pluginId === PLUGIN_ID,
  )?.version;
  return typeof version === "string" && version
    ? join(codexHome, "plugins", "cache", "jig", "jig", version)
    : null;
}

/**
 * Every path resolving `path` passes through: each directory above it, each
 * symbolic link on the way and each link's target. It resolves one component
 * at a time, as the kernel does: a link is followed before the components
 * after it, so `..` climbs from where the link led, never from the text, and
 * only this platform's separators split a component.
 */
function resolutionPaths(path: string): string[] {
  const absolute = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
  const root = parse(absolute).root;
  let current = root;
  const paths = [root];
  const pending = absolute.slice(root.length).split(SEPARATORS);
  let links = 0;
  while (pending.length > 0) {
    const name = pending.shift() as string;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      current = dirname(current);
      paths.push(current);
      continue;
    }
    const next = join(current, name);
    paths.push(next);
    if (!lstatSync(next).isSymbolicLink()) {
      current = next;
      continue;
    }
    if (++links > 40)
      throw new LauncherError(`too many symbolic links: ${path}`);
    const target = readlinkSync(next);
    const targetRoot = parse(target).root;
    if (targetRoot) {
      current = targetRoot;
      paths.push(current);
    }
    pending.unshift(...target.slice(targetRoot.length).split(SEPARATORS));
  }
  return paths;
}

/**
 * Whether no checkout holds the script: a worktree reaper could remove it,
 * and a branch could change it. The path is what runs, so every directory and
 * symbolic link its resolution passes through counts, not only where it ends.
 */
export function outsideCheckout(script: string): boolean {
  return resolutionPaths(script).every(
    (path) => !existsSync(join(path, ".git")),
  );
}

export type PluginList = (program: string) => unknown;

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** Why the launcher stopped a child: its deadline, its output, or a signal to the launcher. */
type StopCause = "deadline" | "output" | "aborted" | NodeJS.Signals;

/** How one supervised child ended. */
interface Outcome {
  code: number | null;
  /** Null when the child ended on its own. */
  stopped: StopCause | null;
  stdout: string;
  stderr: string;
}

interface Supervision {
  deadlineMs: number;
  /** Between `SIGTERM` and `SIGKILL`; zero sends `SIGKILL` at once. */
  graceMs: number;
  /** Captures stdout and stderr, together at most this many bytes; otherwise both are inherited. */
  captureBytes?: number;
  /** Names the child on stderr when it is stopped. */
  announce?: string;
  /** The child's environment, in place of the launcher's own. */
  env?: NodeJS.ProcessEnv;
  /** Ends the child's group at once when it aborts; an aborted signal never starts it. */
  signal?: AbortSignal;
}

/** The longest delay `setTimeout` takes; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * `setTimeout` for any delay: one past the timer's range waits in segments
 * rather than firing at once. `clear` ends it.
 */
function longTimeout(run: () => void, ms: number): { clear(): void } {
  let timer: ReturnType<typeof setTimeout>;
  const arm = (left: number) => {
    timer = setTimeout(
      () => (left > MAX_TIMER_MS ? arm(left - MAX_TIMER_MS) : run()),
      Math.min(left, MAX_TIMER_MS),
    );
  };
  arm(ms);
  return { clear: () => clearTimeout(timer) };
}

/**
 * Runs one child to its end under the launcher's ownership: every process the
 * launcher waits on starts here. The child leads its own process group, so a
 * signal reaches everything that stays in it; a descendant that starts its own
 * session leaves the group and is out of reach. Past the deadline, past the capture
 * budget, or when the launcher itself is told to stop, the group gets
 * `SIGTERM` and, `graceMs` later, `SIGKILL`. At `SIGKILL` the run settles at
 * once: the pipes are destroyed and the child unreferenced, so a descendant
 * still holding them cannot keep the launcher alive. Captured output is
 * decoded once, whole, so a character split across chunks survives. The
 * stop-signal handlers live exactly as long as the child.
 */
function supervise(command: string[], options: Supervision): Promise<Outcome> {
  return new Promise((settle, fail) => {
    if (options.signal?.aborted) {
      settle({ code: null, stopped: "aborted", stdout: "", stderr: "" });
      return;
    }
    const capture = options.captureBytes !== undefined;
    const child = spawn(command[0] as string, command.slice(1), {
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
      detached: true,
      ...(options.env === undefined ? {} : { env: options.env }),
    });
    const signal = (name: NodeJS.Signals) => {
      try {
        process.kill(-(child.pid as number), name);
      } catch {
        child.kill(name);
      }
    };
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let captured = 0;
    let stopped: StopCause | null = null;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const release = () => {
      done = true;
      deadline.clear();
      clearTimeout(escalation);
      for (const name of STOP_SIGNALS) process.off(name, onSignal);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (code: number | null) => {
      if (done) return;
      release();
      // A stopped child's group is ended whole, whatever the child did.
      if (stopped) signal("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      settle({
        code,
        stopped,
        stdout: Buffer.concat(chunks.stdout).toString("utf8"),
        stderr: Buffer.concat(chunks.stderr).toString("utf8"),
      });
    };
    const stop = (
      cause: StopCause,
      reason: string,
      graceMs = options.graceMs,
    ) => {
      if (stopped || done) return;
      stopped = cause;
      if (options.announce)
        console.error(`jig launcher: ${reason}; stopping ${options.announce}`);
      if (graceMs <= 0) {
        finish(null);
        return;
      }
      signal("SIGTERM");
      escalation = setTimeout(() => finish(null), graceMs);
    };
    const deadline = longTimeout(
      () => stop("deadline", `ran past ${options.deadlineMs / 1000}s`),
      options.deadlineMs,
    );
    const onSignal = (name: NodeJS.Signals) => stop(name, `received ${name}`);
    const onAbort = () => stop("aborted", "was cancelled", 0);
    options.signal?.addEventListener("abort", onAbort);
    for (const name of STOP_SIGNALS) process.on(name, onSignal);
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream]?.on("data", (chunk: Buffer) => {
        captured += chunk.length;
        if (captured > (options.captureBytes as number)) {
          stop("output", `printed more than ${options.captureBytes} bytes`, 0);
          return;
        }
        chunks[stream].push(chunk);
      });
    }
    child.on("error", (error) => {
      if (done) return;
      release();
      fail(error);
    });
    // Captured output is whole only once the pipes close.
    child.on(capture ? "close" : "exit", (code) => finish(code));
  });
}

/** The launcher was told to stop: no further lookup or collection runs. */
class LauncherStopped extends LauncherError {
  override name = "LauncherStopped";
}

/**
 * Runs one child to its end with its output captured; one past `timeoutMs`
 * or `maxBytes` is killed with its group and fails the call, and a stop
 * signal ends the call and the launch.
 */
async function captured(
  command: string[],
  timeoutMs: number,
  maxBytes: number,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Outcome> {
  const outcome = await supervise(command, {
    deadlineMs: timeoutMs,
    graceMs: 0,
    captureBytes: maxBytes,
    ...(env === undefined ? {} : { env }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (outcome.stopped === "deadline")
    throw new LauncherError(`did not answer within ${timeoutMs / 1000}s`);
  if (outcome.stopped === "output")
    throw new LauncherError(`printed more than ${maxBytes} bytes`);
  // The launcher aborts a lookup with the signal it was sent as the reason.
  const named = typeof signal?.reason === "string" ? signal.reason : null;
  if (outcome.stopped)
    throw new LauncherStopped(`received ${named ?? outcome.stopped}`);
  return outcome;
}

/** Asks one agent tool `<program> <words> --json`; the tool's answer is parsed. */
async function askTool(
  program: string,
  words: string[],
  signal?: AbortSignal,
  timeoutMs = 30_000,
  maxBytes = 4 * 1024 * 1024,
  env?: NodeJS.ProcessEnv,
): Promise<unknown> {
  const { code, stdout, stderr } = await captured(
    [program, ...words, "--json"],
    timeoutMs,
    maxBytes,
    env,
    signal,
  );
  if (code !== 0) throw new LauncherError(`exited ${code}: ${stderr.trim()}`);
  return JSON.parse(stdout);
}

/** Asks one agent tool for its plugins (`<program> plugin list --json`). */
export function listPlugins(
  program: string,
  timeoutMs?: number,
  maxBytes?: number,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<unknown> {
  return askTool(program, ["plugin", "list"], signal, timeoutMs, maxBytes, env);
}

type Tool = "claude" | "codex";
/** The plugin copy an agent tool names: its `jig.ts` (links resolved), the tool and program that named it. */
export interface InstalledCopy {
  entry: string;
  tool: Tool;
  program: string;
  inPlace: boolean;
  /** The version the tool reports, when it names one. */
  version?: string;
}

interface CandidateSpec {
  tool: Tool;
  program: string;
  localOf: () => Install | null;
  installOf: (value: unknown) => Install | null;
}

/** Resolves one agent tool candidate into an installed copy, or returns a human-readable failure reason. */
async function resolveCandidate(
  candidate: CandidateSpec,
  fallbackList: PluginList,
): Promise<InstalledCopy | string> {
  const { tool, program, localOf, installOf } = candidate;
  let install = localOf();
  // Fall back to the tool CLI when local metadata is missing or points to a stale path.
  if (
    install === null ||
    (!install.inPlace && !existsSync(join(install.directory, "jig.ts")))
  )
    install = installOf(await fallbackList(program));
  if (!install) return `${tool}: ${PLUGIN_ID} is not installed`;
  const entry = join(install.directory, "jig.ts");
  if (!existsSync(entry)) return `${tool}: ${entry} does not exist`;
  if (!outsideCheckout(entry)) return `${tool}: ${entry} is inside a checkout`;
  return {
    entry: realpathSync(entry),
    tool,
    program,
    inPlace: install.inPlace,
    ...reported(install.version),
  };
}

function candidateSpecs(
  programs: { claude?: string; codex?: string },
  codexHome: string | undefined,
  registryEnv: NodeJS.ProcessEnv | null,
): CandidateSpec[] {
  const specs: CandidateSpec[] = [];
  if (programs.claude)
    specs.push({
      tool: "claude",
      program: programs.claude,
      localOf: () =>
        registryEnv === null ? null : readClaudeLocalInstall(registryEnv),
      installOf: claudeInstall,
    });
  if (programs.codex)
    specs.push({
      tool: "codex",
      program: programs.codex,
      // config.toml records whether the plugin is enabled, but not which
      // cached version Codex selected. Ask Codex for that authoritative value.
      localOf: () => null,
      installOf: (value) => {
        const directory = codexPluginDirectory(value, codexHome);
        // The cache folder is named after the version the tool reports.
        return directory === null
          ? null
          : { directory, inPlace: false, version: basename(directory) };
      },
    });
  return specs;
}

/**
 * The installed plugin copy, from the first program that names one outside
 * every checkout. The programs are the absolute paths recorded at install:
 * the job's `PATH` never picks one. When `localEnv` is provided (or `list`
 * is omitted), reads local Claude/Codex metadata first and falls back to
 * `<program> plugin list --json` when absent, malformed or stale.
 */
export async function installedCopy(
  programs: { claude?: string; codex?: string },
  list?: PluginList,
  codexHome?: string,
  localEnv?: NodeJS.ProcessEnv | null,
): Promise<InstalledCopy> {
  const fallbackList = list ?? listPlugins;
  const registryEnv =
    localEnv !== undefined ? localEnv : list === undefined ? process.env : null;
  const failures: string[] = [];
  for (const candidate of candidateSpecs(programs, codexHome, registryEnv)) {
    try {
      const resolved = await resolveCandidate(candidate, fallbackList);
      if (typeof resolved !== "string") return resolved;
      failures.push(resolved);
    } catch (error) {
      if (error instanceof LauncherStopped) throw error;
      failures.push(`${candidate.tool}: ${(error as Error).message}`);
    }
  }
  throw new LauncherError(
    `Cannot find the installed jig plugin (${failures.join("; ") || "no agent tool recorded"}); run jig install again`,
  );
}

/** The installed plugin's `jig.ts`: `installedCopy`'s entry. */
export async function installedEntry(
  programs: { claude?: string; codex?: string },
  list?: PluginList,
  codexHome?: string,
  localEnv?: NodeJS.ProcessEnv | null,
): Promise<string> {
  return (await installedCopy(programs, list, codexHome, localEnv)).entry;
}

function localMarketplace(
  tool: Tool,
  codexHome?: string,
  localEnv: NodeJS.ProcessEnv = process.env,
): { root: string; git: boolean } | null {
  const readers: Record<Tool, () => { root: string; git: boolean } | null> = {
    claude: () => readClaudeLocalMarketplace(localEnv),
    codex: () => readCodexLocalMarketplace(codexHome, localEnv),
  };
  return readers[tool]();
}

/**
 * Why the installed copy is not a release, or null when it is
 * (`released-copy.ts`), with this launcher's supervised runner.
 */
export function checkCopy(
  copy: InstalledCopy,
  signal?: AbortSignal,
  codexHome?: string,
  localEnv: NodeJS.ProcessEnv = process.env,
): Promise<Refusal | null> {
  return verifyReleased(
    {
      ...copy,
      localMarketplace: () => localMarketplace(copy.tool, codexHome, localEnv),
    },
    captured,
    signal,
  );
}

export function parseLauncherArguments(argv: string[]): {
  programs: { claude?: string; codex?: string };
  rest: string[];
} {
  const programs: { claude?: string; codex?: string } = {};
  let index = 0;
  for (; index < argv.length && argv[index] !== "--"; index++) {
    const match = /^--(claude|codex)=(.+)$/.exec(argv[index] as string);
    if (!match)
      throw new LauncherError(`Unknown launcher argument: ${argv[index]}`);
    programs[match[1] as Tool] = match[2] as string;
  }
  return { programs, rest: argv.slice(index + 1) };
}

/**
 * How long one run may take: the machine heavy-run lock's wait
 * (`LOCK_TIMEOUT`, whole seconds, zero included; an hour unless set) and two
 * hours of work after it. A job that sets `JIG_LAUNCHER_DEADLINE_SEC` (whole
 * seconds) names its own bound instead. A value too large to represent as a
 * finite number is not a bound and falls back to the default.
 */
export function runDeadlineMs(env: NodeJS.ProcessEnv = process.env): number {
  const own = env.JIG_LAUNCHER_DEADLINE_SEC ?? "";
  const named = Number(own) * 1000;
  if (/^[1-9][0-9]*$/.test(own) && Number.isFinite(named)) return named;
  const timeout = env.LOCK_TIMEOUT ?? "";
  const given = /^[0-9]+$/.test(timeout)
    ? (Number(timeout) + 7200) * 1000
    : NaN;
  return Number.isFinite(given) ? given : (3600 + 7200) * 1000;
}

/**
 * Runs the command to its exit, bounded: past the deadline, or when the
 * launcher itself is told to stop, the command's process group gets `SIGTERM` and, `graceMs` later,
 * `SIGKILL`, and the run fails whatever status it exits with.
 */
export async function runCommand(
  command: string[],
  deadlineMs = runDeadlineMs(),
  graceMs = 30_000,
  env?: NodeJS.ProcessEnv,
): Promise<number> {
  const { code, stopped } = await supervise(command, {
    deadlineMs,
    graceMs,
    announce: "the run",
    ...(env === undefined ? {} : { env }),
  });
  // A stopped run did not finish, even when the command exits 0 on SIGTERM.
  return stopped ? code || 1 : (code ?? 1);
}

/** Set by the `jig` command scripts earlier releases wrote; dropped from the run's environment. */
const ROLE = "JIG_LAUNCHER_ROLE";

/** The installed `entry`, run by this Bun with its own trusted startup file. */
function entryCommand(entry: string): string[] {
  return [
    process.execPath,
    "--no-env-file",
    `--config=${join(dirname(entry), "runtime", "bunfig.toml")}`,
    entry,
  ];
}

async function main(argv: string[]): Promise<number> {
  const stopped = new AbortController();
  const onSignal = (signal: NodeJS.Signals) => stopped.abort(signal);
  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
  const list: PluginList = (program) =>
    listPlugins(program, undefined, undefined, undefined, stopped.signal);
  try {
    const { programs, rest } = parseLauncherArguments(argv);
    const env = { ...process.env };
    delete env[ROLE];
    const copy = await installedCopy(programs, list, undefined, process.env);
    return await runCommand(
      [...entryCommand(copy.entry), ...rest],
      runDeadlineMs(),
      30_000,
      env,
    );
  } catch (error) {
    console.error(`jig launcher: ${(error as Error).message}`);
    return 1;
  } finally {
    for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
