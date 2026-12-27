// Scope: what an attempt's worktree needs before its agent starts, because the
// agent has no network. The repository's owner lists the commands (setup.ts);
// without a list the dependencies are installed from the lockfile alone, with
// no script of the repository or of a package. The files that the commands
// work on belong to the repository, and an agent may have written them. So
// they run in an isolation of their own: it holds the system's programs, the
// mise installations that the base commit pins and the host has, the worktree
// and an empty home, reaches the registries it may reach, and nothing else of
// this host or its network.
import { spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  describePinnedTools,
  type HostEnvironment,
  type PinnedToolInstall,
  resolvePinnedTools,
} from "@jig/protocol/pinned-tools";
import { isRegistry } from "./config.ts";
import { ProgramFailed } from "./process.ts";
import {
  MALFORMED_REQUEST,
  openRegistryGateway,
  RELAY,
} from "./registry-gateway.ts";
import { registriesOf, type Setup } from "./setup.ts";
import type { PacedGroup } from "./write-pace.ts";

const HOME = "setup-home";
/** Where an isolated agent finds programs too, so both use the same ones. */
const PROGRAMS = ["/usr/local/bin", "/usr/bin"];
/** What a system program needs to start, name a user and check a certificate.
 * The agent sees all of it too. */
const SYSTEM = [
  ...["/usr", "/bin", "/lib", "/lib64"],
  ...["/etc/alternatives", "/etc/group", "/etc/ld.so.cache"],
  ...["/etc/localtime", "/etc/nsswitch.conf", "/etc/passwd", "/etc/ssl/certs"],
];
/** Inside: this program's runtime, and the way to the registries. */
const RUNTIME = "/run/jig/runtime";
const WAY = "/run/jig/registries";
const SHELL_NOT_FOUND = 127;
const SAID_BYTES = 16 * 1024;
const SAID_LINES = 12;
const SAID_LENGTH = 1_000;

interface PackageManager {
  readonly program: string;
  /** A repository with one of these at its top is this package manager's. */
  readonly lockfiles: readonly string[];
  /** Installs what the lockfile names, as copies, and runs no script. */
  readonly install: string;
}

/** What of this host the commands may use. */
export interface Allowed {
  readonly programs?: readonly string[];
  /** Registries the host's owner added, as `host:port`. */
  readonly registries?: readonly string[];
  /** Holds back how fast the commands write. */
  readonly pace?: PacedGroup | undefined;
  /** The host's environment, where mise keeps the installation of its user. */
  readonly env?: HostEnvironment;
}

const PACKAGE_MANAGERS: readonly PackageManager[] = [
  {
    program: "bun",
    lockfiles: ["bun.lock", "bun.lockb"],
    install:
      "bun install --frozen-lockfile --ignore-scripts --backend=copyfile --no-progress",
  },
];

const isFile = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

/** Remove a directory that a program filled. A package manager may leave
 * directories that nobody can write to. */
export function removeTree(path: string): void {
  const open = (directory: string) => {
    chmodSync(directory, 0o700);
    for (const entry of readdirSync(directory, { withFileTypes: true }))
      if (entry.isDirectory()) open(join(directory, entry.name));
  };
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    open(path);
    rmSync(path, { recursive: true, force: true });
  }
}

/** The arguments that run a program, with no variable of this process. */
const isolated = (
  command: readonly string[],
  workspace: string,
  home: string,
  way: string,
  programs: readonly string[],
  pinned: readonly PinnedToolInstall[],
): string[] => [
  ...["--unshare-all", "--unshare-user", "--disable-userns"],
  ...["--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv"],
  ...[...SYSTEM, ...programs].flatMap((path) => ["--ro-bind-try", path, path]),
  ...["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"],
  ...["--ro-bind", process.execPath, RUNTIME, "--ro-bind", way, WAY],
  ...["--bind", workspace, workspace, "--bind", home, "/home/setup"],
  // It says where the repository is, and the harness follows it outside.
  ...["--ro-bind-try", join(workspace, ".git"), join(workspace, ".git")],
  ...pinned.flatMap((tool) => ["--ro-bind", tool.installDir, tool.at]),
  ...["--setenv", "HOME", "/home/setup"],
  ...[
    "--setenv",
    "PATH",
    [...pinned.flatMap((tool) => tool.pathDirs), ...programs].join(":"),
  ],
  // Away from the worktree, whose settings could load code into the runtime.
  ...["--chdir", "/", "--", RUNTIME, "--config=/dev/null", "--no-env-file"],
  ...["--no-install", "-e", RELAY, WAY, workspace, ...command],
];

/** The last lines of what a command printed, as a journal can hold them. */
function lastLines(printed: Buffer): string {
  const lines = stripVTControlCharacters(printed.toString("utf8"))
    .split(/[\r\n]+/)
    .map((line) => line.replace(/\p{Cc}/gu, " ").trimEnd())
    .filter(Boolean);
  return lines.slice(-SAID_LINES).join("\n").slice(-SAID_LENGTH);
}

/** The program a shell, or Bun running a package's script, did not find. */
const missingProgram = (said: string): string | undefined =>
  /^(?:.*: )?(\S+): (?:command )?not found$/m.exec(said)?.[1] ??
  /: command not found: (\S+)$/m.exec(said)?.[1];

/** Run bubblewrap to its end, and return its exit code and its last lines.
 * `onStdout` gets what it prints on standard output. */
async function runIsolated(
  args: readonly string[],
  signal: AbortSignal,
  onStdout?: (chunk: Buffer) => void,
  pace?: PacedGroup,
) {
  if (signal.aborted) return { code: null, said: "" };
  const bwrap = "/usr/bin/bwrap";
  const [program = bwrap, ...rest] = pace?.within(bwrap, args) ?? [
    bwrap,
    ...args,
  ];
  const child = spawn(program, rest, {
    // What is inside can read the variables bubblewrap itself started with.
    env: {},
    stdio: ["ignore", "pipe", "pipe"],
  });
  let printed = Buffer.alloc(0);
  const keep = (chunk: Buffer) => {
    printed = Buffer.concat([printed, chunk]).subarray(-SAID_BYTES);
  };
  child.stdout.on("data", onStdout ?? keep);
  child.stderr.on("data", keep);
  const { promise, resolve } = Promise.withResolvers<number | null>();
  child.on("error", (error) => {
    keep(Buffer.from(error.message));
    resolve(null);
  });
  // Not its exit: until its output closes, something inside may still write.
  child.on("close", resolve);
  const kill = () => child.kill("SIGKILL");
  signal.addEventListener("abort", kill, { once: true });
  try {
    const code = await promise;
    return { code, said: lastLines(printed) };
  } finally {
    signal.removeEventListener("abort", kill);
  }
}

/** The steps of a workspace: the owner's, or the install that a lockfile asks
 * for when the base commit and the worktree both have it. */
function stepsOf(workspace: string, { commands, lockfiles }: Setup) {
  if (commands)
    return commands.map((command, index) => ({
      command,
      name: `Setup command ${index + 1} of ${commands.length}, "${command.slice(0, 200)}",`,
    }));
  const here = (name: string) =>
    lockfiles.includes(name) && isFile(join(workspace, name));
  return PACKAGE_MANAGERS.filter((each) => each.lockfiles.some(here)).map(
    ({ install, program }) => ({
      command: install,
      name: `The dependencies were not installed: ${program}`,
    }),
  );
}

/** Open the way to the registries. Without one the work is given back. */
async function openWay(registries: readonly string[]) {
  try {
    return await openRegistryGateway(registries);
  } catch (error) {
    throw new ProgramFailed(
      `The way to the registries did not open: ${String(error)}`,
    );
  }
}

/** Note any hosts the registry gateway refused, for a failed setup step. */
function refusedRegistriesNote(refused: readonly string[]): string {
  if (refused.length === 0) return "";
  const hosts = refused.filter((entry) => entry !== MALFORMED_REQUEST);
  const unnamable = hosts.filter((host) => !isRegistry(host));
  const notes = [];
  if (unnamable.length < hosts.length)
    notes.push("allowed hosts can be added under registries in host.json");
  if (unnamable.length > 0)
    notes.push(
      `registries in host.json are host names in lower case, so they cannot allow ${unnamable.join(", ")}`,
    );
  const hint = notes.length > 0 ? ` (${notes.join("; ")})` : "";
  return `; the registry gateway refused ${refused.join(", ")}${hint}`;
}

/** Why a setup may have met its time limit on a host that names a rate. */
const pacedNote = (mibPerSecond: number | undefined): string =>
  mibPerSecond === undefined
    ? ""
    : `; this host holds what its preparations write to about ${mibPerSecond} MiB each second (preparationMiBPerSecond in host.json), and the stops for that count`;

/** Format the diagnostic for a setup step that did not succeed. */
export function setupFailureMessage(failure: {
  readonly name: string;
  readonly code: number | null;
  readonly said: string;
  readonly programs: readonly string[];
  readonly refused: readonly string[];
  readonly timedOutMinutes?: number;
  /** The rate the step was held to, when it was. */
  readonly mibPerSecond?: number | undefined;
}): string {
  const { name, code, said, programs, refused, timedOutMinutes } = failure;
  const lines = said && `\n${said}`;
  const blocked = refusedRegistriesNote(refused);
  if (timedOutMinutes !== undefined)
    return `${name} still ran when the ${timedOutMinutes} minutes for the setup were over${pacedNote(failure.mibPerSecond)}${blocked}${lines}`;
  const missing = code === SHELL_NOT_FOUND && missingProgram(said);
  // A path is the repository's own, not a program of this host.
  const where = missing && !missing.includes("/");
  return where
    ? `${name} failed: ${missing}: not found on this host, in ${programs.join(" or ")}${blocked}${lines}`
    : `${name} failed with exit code ${code}${blocked}${lines}`;
}

/** Prepare `workspace` as `setup` says. Throws ProgramFailed, with the last
 * lines of the command, when that fails. `root` is the attempt's. */
export async function prepareWorkspace(
  root: string,
  workspace: string,
  setup: Setup,
  signal: AbortSignal,
  {
    programs = PROGRAMS,
    registries: added = [],
    env = process.env,
    pace,
  }: Allowed = {},
): Promise<void> {
  const pinned =
    setup.tools === undefined || setup.tools.length === 0
      ? { provided: [], missing: [] }
      : resolvePinnedTools(setup.tools, env);
  if (pinned.missing.length > 0)
    throw new ProgramFailed(
      `The base commit pins ${describePinnedTools(pinned.missing)}, which ${
        pinned.missing.length === 1 ? "is" : "are"
      } not installed on this host under mise`,
    );
  const steps = stepsOf(workspace, setup);
  if (steps.length === 0) return;
  // Another attempt must not get what this repository's files put there.
  const home = join(root, HOME);
  mkdirSync(home, { mode: 0o700 });
  const late = AbortSignal.timeout(setup.minutes * 60_000);
  const ended = AbortSignal.any([signal, late]);
  try {
    using gateway = await openWay([...registriesOf(setup.lockfiles), ...added]);
    for (const { command, name } of steps) {
      const { code, said } = await runIsolated(
        isolated(
          ["/bin/sh", "-c", command],
          workspace,
          home,
          gateway.path,
          programs,
          pinned.provided,
        ),
        ended,
        undefined,
        pace,
      );
      // Only what this step asked for: an earlier one may have got past a 403.
      const refused = gateway.takeRefused();
      if (signal.aborted) throw new ProgramFailed(`${name} was stopped`);
      if (late.aborted)
        throw new ProgramFailed(
          setupFailureMessage({
            name,
            code,
            said,
            programs,
            refused,
            timedOutMinutes: setup.minutes,
            mibPerSecond: pace?.mibPerSecond,
          }),
        );
      if (code === 0) continue;
      throw new ProgramFailed(
        setupFailureMessage({
          name,
          code,
          said,
          programs,
          refused,
        }),
      );
    }
  } finally {
    try {
      removeTree(home);
    } catch {
      // It goes with the attempt, whose end reports what it cannot remove.
    }
  }
}

/** Run one program in a prepared `workspace`, in the isolation of its setup
 * and without a way to any registry. It mounts no mise installation, so the
 * program sees the system's programs alone. `said` is the end of its standard
 * error. */
export async function runInWorkspace(
  root: string,
  workspace: string,
  command: readonly string[],
  signal: AbortSignal,
  maxOutputBytes: number,
) {
  const home = join(root, HOME);
  mkdirSync(home, { mode: 0o700, recursive: true });
  const ended = new AbortController();
  const chunks: Buffer[] = [];
  let size = 0;
  using gateway = await openWay([]);
  const { code, said } = await runIsolated(
    isolated(command, workspace, home, gateway.path, PROGRAMS, []),
    AbortSignal.any([signal, ended.signal]),
    (chunk) => {
      size += chunk.byteLength;
      if (size > maxOutputBytes) ended.abort();
      else chunks.push(chunk);
    },
  );
  return {
    code,
    said,
    stdout: Buffer.concat(chunks).toString("utf8"),
    isTooLong: size > maxOutputBytes,
  };
}
