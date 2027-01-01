// Scope: local program discovery and permission checks before the installer builds.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  BUBBLEWRAP,
  isolationProbeCommand,
  SETPRIV,
} from "../../packages/harness/src/isolation-command.ts";
import type { Account, Accounts } from "./accounts.ts";
import { agentChoices, chosenHarness } from "./answers.ts";
import type { Runner } from "./commands.ts";
import { AGENTS_USER, HUB_USER } from "./layout.ts";
import { HubInstallError } from "./staging.ts";

export { BUBBLEWRAP };

export const which = (name: string) => Bun.which(name) ?? undefined;

function ancestorsProblem(
  start: string,
  expectedOwner: number,
): string | undefined {
  for (let at = dirname(start); ; at = dirname(at)) {
    const parent = statSync(at);
    const sticky = (parent.mode & 0o1000) !== 0;
    const ownerOk =
      parent.uid === 0 || (expectedOwner !== 0 && parent.uid === expectedOwner);
    if (!ownerOk || ((parent.mode & 0o022) !== 0 && !sticky))
      return `${at} can be changed by another account`;
    if (at === dirname(at)) return undefined;
  }
}

function rootOwnedProblem(path: string, expectedOwner = 0): string | undefined {
  try {
    const real = realpathSync(path);
    const stat = statSync(real);
    if (!stat.isFile() || (stat.mode & 0o111) === 0)
      return `${real} is not an executable file`;
    if (stat.uid !== expectedOwner || (stat.mode & 0o022) !== 0)
      return `${real} must be owned by root and protected from other writers`;
    return (
      ancestorsProblem(path, expectedOwner) ??
      (real === path ? undefined : ancestorsProblem(real, expectedOwner))
    );
  } catch {
    return `${path} does not exist or cannot be read`;
  }
}

/** Why the agents' isolation cannot start. It is tried as `account`, the way
 * its services start: with its own groups and the limits set for it. Without
 * one it is tried as the person who runs this. */
export function bubblewrapProblem(
  runner: Runner,
  bwrapPath = BUBBLEWRAP,
  expectedOwner = 0,
  account?: Account,
): string | undefined {
  const trust = rootOwnedProblem(bwrapPath, expectedOwner);
  if (trust !== undefined)
    return `bubblewrap at ${bwrapPath} is not trusted (${trust}). Install your distribution's bubblewrap package at ${BUBBLEWRAP}.`;
  try {
    const probe = isolationProbeCommand(bwrapPath);
    const ran =
      account === undefined
        ? runner(probe, { cwd: "/", env: {}, timeoutMs: 15_000 })
        : runner([...asRoot(), RUNUSER, "-u", account.name, "--", ...probe], {
            cwd: "/",
            // sudo may ask for a password here.
            timeoutMs: 120_000,
          });
    if (ran.exitCode === 0) return undefined;
    return isolationProblem(
      ran.stderr.trim() || "the probe did not start",
      account,
    );
  } catch (error) {
    return isolationProblem(String(error), account);
  }
}

// Not every sudo policy searches the system's own directories.
const RUNUSER =
  Bun.which("runuser", { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" }) ?? "runuser";

const asRoot = () => (process.getuid?.() === 0 ? [] : ["sudo", "--"]);

function isolationProblem(reason: string, account?: Account): string {
  return `bubblewrap could not start the agent isolation (${reason}). This was checked as ${account?.name ?? "the person who runs the installer"}. Ask the machine owner to use a host that supports these namespaces or review the distribution's bubblewrap profile. See tools/hub-install/README.md (When bubblewrap cannot start the isolation) for the Ubuntu 24.04 steps and the scope of any AppArmor, kernel or container policy change.`;
}

export const SYSTEM_TOOLS = {
  sudo: "Install sudo and use an account authorized for the protected install.",
  git: "Install Git with your system package manager.",
  openssl: "Install OpenSSL with your system package manager.",
  cp: "Install GNU coreutils for cp --reflink=auto.",
  flock: "Install util-linux for flock.",
  setpriv: `Install util-linux, with setpriv at ${SETPRIV}.`,
  runuser: "Install util-linux for runuser.",
  getent: "Install the system's getent utility.",
  useradd: "Install the system's useradd utility.",
  loginctl:
    "Install systemd with its login manager and sign in on this machine.",
} as const;

/** Programs that some distributions keep off a person's own PATH. */
const ADMIN_TOOLS: ReadonlySet<string> = new Set(["useradd", "runuser"]);

export function systemToolProblem(name: string): string | undefined {
  // The access check and every attempt start this very file.
  if (name === "setpriv") return rootOwnedProblem(SETPRIV);
  const isFound =
    which(name) !== undefined ||
    (ADMIN_TOOLS.has(name) &&
      Bun.which(name, { PATH: "/usr/sbin:/sbin" }) !== null);
  return isFound ? undefined : "not found";
}

export function systemdProblem(runner: Runner): string | undefined {
  const stat = lstatSync("/run/systemd/system", { throwIfNoEntry: false });
  if (stat?.isDirectory() !== true || which("systemctl") === undefined)
    return "systemd is not running or systemctl is missing";
  const version = runner(["systemctl", "--version"], { timeoutMs: 10_000 });
  if (version.exitCode !== 0) return "systemctl cannot be read";
  return undefined;
}

interface ProgramProbe {
  readonly name: string;
  readonly path?: string;
  readonly account?: Account;
}

interface ProgramAccess {
  readonly path: string;
  readonly status: "ok" | "unreadable" | "outside-path";
}

// Look up the command in the same sudo PATH that setupAgents uses. Only
// setpriv and the system shell and test command run here. The candidate itself is never run.
const CHECK_ACCESS = `
while [ "$#" -gt 0 ]; do
  name=$1 path=$2 uid=$3 gid=$4
  shift 4
  visible=1
  if [ "$name" != - ]; then
    if found=$(command -v "$name"); then path=$found; else visible=0; fi
  fi
  if [ "$path" = - ]; then
    printf 'missing\\n'
  elif ! ${SETPRIV} --reuid "$uid" --regid "$gid" --clear-groups --no-new-privs -- \\
      /usr/bin/test -r "$path" -a -x "$path"; then
    printf 'unreadable %s\\n' "$path"
  elif [ "$visible" = 0 ]; then
    printf 'outside-path %s\\n' "$path"
  else
    printf 'ok %s\\n' "$path"
  fi
done`;

function readAccess(line: string | undefined): ProgramAccess | undefined {
  const match = /^(ok|unreadable|outside-path) (\/.*)$/.exec(line ?? "");
  if (line === "missing") return undefined;
  const status = match?.[1];
  const path = match?.[2];
  if (
    path === undefined ||
    (status !== "ok" && status !== "unreadable" && status !== "outside-path")
  )
    throw new HubInstallError(
      "The service-account access check gave an invalid result. Check the system's sudo and util-linux installation.",
    );
  return { path, status };
}

function checkAccess(
  runner: Runner,
  probes: readonly ProgramProbe[],
): Map<ProgramProbe, ProgramAccess | undefined> {
  const args = probes.flatMap(({ name, path, account }) => [
    name,
    path ?? "-",
    String(account?.uid ?? 65534),
    String(account?.gid ?? 65534),
  ]);
  const ran = runner(
    ["sudo", "--", "/bin/sh", "-c", CHECK_ACCESS, "check", ...args],
    {
      cwd: "/",
      timeoutMs: 120_000,
    },
  );
  const lines = ran.stdout.split("\n").slice(0, -1);
  if (ran.exitCode !== 0 || lines.length !== probes.length)
    throw new HubInstallError(
      "Run the installer from a terminal as a user authorized to use sudo for its read-only program checks.",
    );
  return new Map(
    probes.map((probe, index) => [probe, readAccess(lines[index])]),
  );
}

function programProblem(
  path: string | undefined,
  access: ProgramAccess | undefined,
  user: string,
): string | undefined {
  if (path === undefined) return "was not found";
  if (access?.status === "unreadable")
    return `at ${path} cannot be read and executed by ${user}`;
  if (access?.status === "outside-path")
    return `at ${path} is outside the protected install's PATH`;
  return rootOwnedProblem(path);
}

function bunProblem(
  path: string,
  probes: readonly ProgramProbe[],
  checked: ReadonlyMap<ProgramProbe, ProgramAccess | undefined> | undefined,
): string | undefined {
  const users = [HUB_USER, AGENTS_USER].filter((_user, index) => {
    const probe = probes[index];
    return probe !== undefined && checked?.get(probe)?.status === "unreadable";
  });
  if (users.length > 0)
    return `at ${path} cannot be read and executed by ${users.join(" and ")}`;
  const trust = rootOwnedProblem(path);
  if (trust !== undefined) return trust;
  // ProtectHome hides these locations even when the file passes the Unix access check.
  const hidden = /^\/(?:home|root|run\/user)(?:\/|$)/;
  if (hidden.test(path) || hidden.test(realpathSync(path)))
    return `at ${path} is hidden from the hub service by systemd's ProtectHome`;
  return undefined;
}

const AGENT_STEP =
  "If the CLI is in your home directory, reinstall it system-wide from the vendor's distribution. Put its executable on the PATH used by sudo, for example under /usr/bin. Keep it root-owned and readable and executable by jig-agents.";

type AgentChoice = ReturnType<typeof agentChoices>[number];
type ReportProblem = (label: string, problem: string | undefined) => void;

function requestedAgents(
  selected: string | undefined,
  add: ReportProblem,
): readonly AgentChoice[] {
  try {
    return selected?.trim() ? [chosenHarness(selected)] : agentChoices();
  } catch (error) {
    add(
      "Agent",
      `${(error as Error).message}. Choose one with --agent and install its CLI system-wide.`,
    );
    return [];
  }
}

function availableAgents(
  choices: readonly AgentChoice[],
  agents: readonly ProgramProbe[],
  problemFor: (candidate: ProgramProbe) => string | undefined,
  add: ReportProblem,
): string[] {
  const available: string[] = [];
  const problems: string[] = [];
  for (const [index, choice] of choices.entries()) {
    const candidate = agents[index];
    if (candidate === undefined) continue;
    const problem = problemFor(candidate);
    if (problem === undefined) available.push(choice.name);
    else problems.push(`${choice.label} (${choice.program}) ${problem}`);
  }
  if (problems.length > 0 && available.length === 0)
    add("Agent CLI", `${problems.join(". ")}. ${AGENT_STEP}`);
  return available;
}

export function checkPrograms(
  runner: Runner,
  accounts: Partial<Accounts>,
  selected: string | undefined,
  add: ReportProblem,
): { readonly agents: string[]; readonly canUseAccounts: boolean } {
  const choices = requestedAgents(selected, add);
  const bun = process.execPath;
  const bunProbes = [accounts.hub, accounts.agents].map((account) => ({
    name: "-",
    path: bun,
    ...(account === undefined ? {} : { account }),
  }));
  const probe = (name: string): ProgramProbe => {
    const path = which(name);
    return {
      name,
      ...(path === undefined ? {} : { path }),
      ...(accounts.agents === undefined ? {} : { account: accounts.agents }),
    };
  };
  const git = probe("git");
  const gh = probe("gh");
  const agents = choices.map(({ program }) => probe(program));
  let checked: ReturnType<typeof checkAccess> | undefined;
  if (which("sudo") && systemToolProblem("setpriv") === undefined) {
    try {
      checked = checkAccess(runner, [...bunProbes, git, gh, ...agents]);
    } catch (error) {
      add("Service account access", (error as Error).message);
    }
  }
  const runtime = bunProblem(bun, bunProbes, checked);
  add(
    "Bun",
    runtime &&
      `${runtime}. Install this checkout's Bun version at a root-owned system path outside home directories, then use that Bun to run the installer.`,
  );
  const problemFor = (candidate: ProgramProbe) => {
    const access = checked?.get(candidate);
    return programProblem(access?.path ?? candidate.path, access, AGENTS_USER);
  };
  const gitProblem = problemFor(git);
  if (git.path !== undefined)
    add(
      "Git for agents",
      gitProblem &&
        `${gitProblem}. Install Git system-wide where jig-agents can read and execute it.`,
    );
  const ghProblem = problemFor(gh);
  add(
    "GitHub CLI (gh)",
    ghProblem &&
      `${ghProblem}. Install GitHub CLI system-wide where jig-agents can read and execute it.`,
  );
  return {
    agents: availableAgents(choices, agents, problemFor, add),
    canUseAccounts: checked !== undefined,
  };
}
