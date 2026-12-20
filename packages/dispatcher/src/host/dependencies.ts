// Scope: the dependencies of an attempt's worktree. The agent has no network,
// so they are installed before it starts, from the lockfile alone. The files
// that decide what is fetched belong to the repository, and an agent may have
// written them. So the package manager runs in an isolation of its own: it
// reaches its registry, the worktree and an empty cache, and nothing else of
// this host or its network. No script of the repository or of a package runs.
import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ProgramFailed, runTool } from "./process.ts";
import { openRegistryGateway, RELAY } from "./registry-gateway.ts";

const INSTALL_MS = 300_000;
const CACHE = "dependency-cache";
/** Where an isolated agent finds programs too, so both use the same ones. */
const PROGRAMS = ["/usr/local/bin", "/usr/bin"];
/** What a system program needs to start. The agent sees all of it too. */
const SYSTEM = ["/usr", "/bin", "/lib", "/lib64"];
/** Inside: this program's runtime, and the way to the registries. */
const RUNTIME = "/run/jig/runtime";
const WAY = "/run/jig/registries";

interface PackageManager {
  readonly name: string;
  /** A worktree with one of these at its top is this package manager's. */
  readonly lockfiles: readonly string[];
  /** Installs what the lockfile names, as copies, and runs no script. */
  readonly install: readonly string[];
  /** The variable that names its cache. */
  readonly cache: string;
  /** The public registry it fetches from, as `host:port`. */
  readonly registry: string;
}

/** What of this host an install may use. */
interface Allowed {
  readonly programs: readonly string[];
  /** Registries instead of the package manager's public one. */
  readonly registries?: readonly string[];
}

const PACKAGE_MANAGERS: readonly PackageManager[] = [
  {
    name: "Bun",
    lockfiles: ["bun.lock", "bun.lockb"],
    install: [
      "bun",
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--backend=copyfile",
      "--no-progress",
    ],
    cache: "BUN_INSTALL_CACHE_DIR",
    registry: "registry.npmjs.org:443",
  },
];

const isFile = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

/** The command that installs, with no variable of this process. */
const isolated = (
  { install, cache: variable }: PackageManager,
  workspace: string,
  cache: string,
  way: string,
  programs: readonly string[],
): string[] => [
  ...["-i", "/usr/bin/bwrap"],
  ...["--unshare-all", "--unshare-user", "--disable-userns"],
  ...["--die-with-parent", "--new-session", "--cap-drop", "ALL"],
  ...[...SYSTEM, ...programs].flatMap((path) => ["--ro-bind-try", path, path]),
  ...["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"],
  ...["--ro-bind", process.execPath, RUNTIME, "--ro-bind", way, WAY],
  ...["--bind", workspace, workspace, "--bind", cache, "/cache"],
  ...["--setenv", "HOME", "/tmp", "--setenv", "PATH", programs.join(":")],
  ...["--setenv", variable, "/cache"],
  // Away from the worktree, whose settings could load code into the runtime.
  ...["--chdir", "/", "--", RUNTIME, "--config=/dev/null", "--no-env-file"],
  ...["--no-install", "-e", RELAY, WAY, workspace, ...install],
];

/** Install what the lockfile of `workspace` names, if it has one that this
 * host knows. Throws ProgramFailed when that fails. `root` is the attempt's. */
export async function installDependencies(
  root: string,
  workspace: string,
  signal: AbortSignal,
  { programs, registries }: Allowed = { programs: PROGRAMS },
): Promise<void> {
  const manager = PACKAGE_MANAGERS.find(({ lockfiles }) =>
    lockfiles.some((name) => isFile(join(workspace, name))),
  );
  if (!manager) return;
  // Another attempt must not get what this repository's lockfile put there.
  const cache = join(root, CACHE);
  mkdirSync(cache, { mode: 0o700 });
  try {
    using gateway = await openRegistryGateway(registries ?? [manager.registry]);
    const command = isolated(manager, workspace, cache, gateway.path, programs);
    await runTool("/usr/bin/env", command, { signal, timeoutMs: INSTALL_MS });
  } catch (error) {
    if (!(error instanceof ProgramFailed)) throw error;
    throw new ProgramFailed(
      `The dependencies were not installed with the ${manager.name} in ${programs.join(" or ")}: ${error.message}`,
    );
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}
