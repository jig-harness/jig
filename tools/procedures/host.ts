/**
 * What this host brings to a confinement: the programs that enforce it and
 * the runtime a check is started with. Programs are taken from the system's
 * own directories and only when root alone can change them, never through an
 * inherited search path. Whatever is missing is named, and nothing stands in
 * for it.
 */
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { sha256 } from "./canonical.ts";
import { type HostPrograms, type ReadOnlyMount, RUNTIME } from "./sandbox.ts";
import { hasUnifiedGroups } from "./scope.ts";
import {
  corePatternProblem,
  inSystemLibraries,
  interpreterOf,
  librariesIn,
  systemProgram,
} from "./system-files.ts";

/** How long the loader may take to list a program's libraries. */
const LISTING_MS = 10_000;

const CORE_PATTERN = "/proc/sys/kernel/core_pattern";

/** A file up to this size is identified by its bytes, a larger one by its size and time. */
const HASHED_BYTES = 1024 * 1024;

export interface Host {
  architecture: string;
  kernel: string;
  /** Where the user's service manager listens. */
  runtimeDirectory: string;
  programs: HostPrograms;
  /** The runtime first, then its loader and libraries, each at the path it is looked up at. */
  runtime: readonly ReadOnlyMount[];
}

const missing = (reason: string) => failed("not-confined", reason);

function findPrograms(): Outcome<HostPrograms, "not-confined"> {
  const names = {
    systemdRun: "systemd-run",
    systemctl: "systemctl",
    bubblewrap: "bwrap",
    env: "env",
    prlimit: "prlimit",
  };
  const found: HostPrograms = { ...names };
  for (const [key, name] of Object.entries(names)) {
    const program = systemProgram(name);
    if (!program.ok) return program;
    found[key as keyof HostPrograms] = program.value;
  }
  return ok(found);
}

/** What a program said on standard error, for a person: one bounded line. */
export const lineOf = (said: Uint8Array): string =>
  new TextDecoder()
    .decode(said)
    .replace(/\p{Cc}+/gu, " ")
    .trim()
    .slice(0, 300);

/** How a program that did not succeed ended, with what it said; `null` when it did succeed. */
export function failureOf(
  child: Pick<
    Bun.SyncSubprocess<"ignore", "pipe">,
    "exitCode" | "signalCode" | "exitedDueToTimeout" | "stderr"
  >,
  timeoutMs: number,
): string | null {
  if (child.exitCode === 0) return null;
  const end = child.exitedDueToTimeout
    ? `it did not end within ${timeoutMs} ms`
    : child.signalCode
      ? `it was ended by ${child.signalCode}`
      : `it exited with status ${child.exitCode}`;
  const said = lineOf(child.stderr);
  return said === "" ? end : `${end}: ${said}`;
}

function startOf(path: string): Uint8Array {
  const bytes = new Uint8Array(64 * 1024);
  const file = openSync(path, "r");
  try {
    return bytes.subarray(0, readSync(file, bytes));
  } finally {
    closeSync(file);
  }
}

/** The runtime at `bun` with everything it loads, each at the path the loader looks for it at. */
function findRuntime(bun: string): Outcome<ReadOnlyMount[], "not-confined"> {
  const start = attempt("not-confined", "the runtime could not be read", () =>
    startOf(bun),
  );
  if (!start.ok) return start;
  const loader = interpreterOf(start.value);
  if (loader === null || !inSystemLibraries(loader))
    return missing(
      `${bun} names no loader in the system's library directories`,
    );
  const listing = attempt("not-confined", "the loader could not be run", () =>
    Bun.spawnSync([loader, "--list", bun], {
      env: {},
      cwd: "/",
      timeout: LISTING_MS,
    }),
  );
  if (!listing.ok) return listing;
  const problem = failureOf(listing.value, LISTING_MS);
  if (problem !== null)
    return missing(
      `the loader could not list the runtime's libraries: ${problem}`,
    );
  const libraries = librariesIn(listing.value.stdout.toString());
  if (!libraries.ok) return libraries;
  return ok([
    { source: bun, target: RUNTIME },
    ...[loader, ...libraries.value].map((path) => ({
      source: path,
      target: path,
    })),
  ]);
}

/** The directory of this user's service manager, when one is running. */
function findServiceManager(): Outcome<string, "not-confined"> {
  const user = process.getuid?.();
  const directory = process.env.XDG_RUNTIME_DIR ?? `/run/user/${user}`;
  return existsSync(join(directory, "systemd/private"))
    ? ok(directory)
    : missing(
        `no user service manager listens in ${directory}; \`loginctl enable-linger\` starts one for a user without a login session`,
      );
}

/** The environment a request to the user's service manager needs, and nothing this process inherited. */
export function serviceEnvironment(
  runtimeDirectory: string,
): Record<string, string> {
  const bus = join(runtimeDirectory, "bus");
  return {
    XDG_RUNTIME_DIR: runtimeDirectory,
    ...(existsSync(bus)
      ? { DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` }
      : {}),
  };
}

/** The parts of a confinement on this host, with `bun` as the runtime of its checks. */
export function findHost(
  bun: string = process.execPath,
): Outcome<Host, "not-confined"> {
  if (process.platform !== "linux")
    return missing(
      `checks are confined on Linux, and this is ${process.platform}`,
    );
  if (!hasUnifiedGroups())
    return missing("the host has no unified control group hierarchy");
  const cores = attempt(
    "not-confined",
    "what the host does with a crashed program's memory could not be read",
    () => corePatternProblem(readFileSync(CORE_PATTERN, "utf8")),
  );
  if (!cores.ok) return cores;
  if (cores.value !== null) return missing(cores.value);
  const programs = findPrograms();
  if (!programs.ok) return programs;
  const runtimeDirectory = findServiceManager();
  if (!runtimeDirectory.ok) return runtimeDirectory;
  const runtime = findRuntime(realpathSync(bun));
  if (!runtime.ok) return runtime;
  return ok({
    architecture: process.arch,
    kernel: release(),
    runtimeDirectory: runtimeDirectory.value,
    programs: programs.value,
    runtime: runtime.value,
  });
}

interface FileIdentity {
  path: string;
  bytes: number;
  modified: string;
  digest: string | null;
}

function fileIdentity(path: string): FileIdentity {
  const stat = statSync(path, { bigint: true });
  const bytes = Number(stat.size);
  return {
    path,
    bytes,
    modified: String(stat.mtimeNs),
    digest: bytes <= HASHED_BYTES ? sha256(readFileSync(path)) : null,
  };
}

/** What tells this host from itself after an update: cheap enough to read before every check. */
export function hostIdentity(host: Host): Outcome<object, "not-confined"> {
  return attempt(
    "not-confined",
    "a program the confinement needs could not be read",
    () => ({
      architecture: host.architecture,
      kernel: host.kernel,
      cores: readFileSync(CORE_PATTERN, "utf8"),
      runtime: `${Bun.version}+${Bun.revision}`,
      files: [
        ...Object.values(host.programs),
        ...host.runtime.map(({ source }) => source),
      ].map(fileIdentity),
    }),
  );
}
