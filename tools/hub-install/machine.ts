// Scope: the read-only checks before the installer changes anything. A
// machine that cannot keep the hub's account, service and private boundary
// intact is refused here, before ports are checked or a build starts.
import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { harnesses } from "../../plugin/shared/agent-harness/index.ts";
import {
  CLAUDE_CODE_RUNTIME,
  CODEX_RUNTIME,
} from "../../plugin/shared/agent-harness/port.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { accountsProblem, readAccounts } from "./accounts.ts";
import { type Runner, runCommand } from "./commands.ts";
import { dashboardOriginFor, existingPorts, readJson } from "./config.ts";
import {
  DASHBOARD_PORT,
  DEFAULT_PORTS,
  INSTALL_MARKER_TEXT,
  type HubInstallLayout,
  type HubInstallPaths,
  pathsOf,
} from "./layout.ts";
import { serveState } from "./services.ts";
import { HubInstallError } from "./staging.ts";

/** The exact bubblewrap executable the harness and dispatcher invoke. */
export const BUBBLEWRAP = "/usr/bin/bwrap";

export interface TailscaleInfo {
  readonly dnsName: string;
  readonly login: string;
  readonly dashboardOrigin: string;
}

export interface MachineCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface MachineReport {
  readonly checks: readonly MachineCheck[];
  readonly tailscale: TailscaleInfo;
  readonly existing: boolean;
}

function which(name: string): string | undefined {
  return Bun.which(name) ?? undefined;
}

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
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return `${path} does not exist`;
  }
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(real);
  } catch {
    return `${path} cannot be read`;
  }
  if (!stat.isFile() || (stat.mode & 0o111) === 0)
    return `${real} is not an executable file`;
  if (stat.uid !== expectedOwner || (stat.mode & 0o022) !== 0)
    return `${real} is not owned by root and protected from other writers`;
  return (
    ancestorsProblem(path, expectedOwner) ??
    (real === path ? undefined : ancestorsProblem(real, expectedOwner))
  );
}

function requires(name: string): string | undefined {
  return which(name) === undefined ? `${name} is not on PATH` : undefined;
}

function systemdProblem(runner: Runner): string | undefined {
  const stat = lstatSync("/run/systemd/system", { throwIfNoEntry: false });
  if (stat === undefined || !stat.isDirectory())
    return "systemd is not running on this machine";
  const version = runner(["systemctl", "--version"], { timeoutMs: 10_000 });
  if (version.exitCode !== 0) return "systemctl cannot be read";
  return undefined;
}

export function bubblewrapProblem(
  runner: Runner,
  bwrapPath: string = BUBBLEWRAP,
  expectedOwner = 0,
): string | undefined {
  const trust = rootOwnedProblem(bwrapPath, expectedOwner);
  if (trust !== undefined)
    return `bubblewrap at ${bwrapPath} is not trusted: ${trust}`;
  const ran = runner(
    [
      bwrapPath,
      "--unshare-user",
      "--unshare-net",
      "--ro-bind",
      "/",
      "/",
      "--proc",
      "/proc",
      "--",
      "/bin/true",
    ],
    { timeoutMs: 15_000 },
  );
  if (ran.exitCode !== 0)
    return `bubblewrap user namespaces are unavailable: ${ran.stderr.trim()}`;
  return undefined;
}

function loginProblem(runner: Runner): string | undefined {
  const ran = runner(["loginctl", "list-users", "--no-legend"], {
    timeoutMs: 10_000,
  });
  if (ran.exitCode !== 0)
    return `cannot list the machine's logins: ${ran.stderr.trim()}`;
  const users = ran.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((uid) => /^\d+$/.test(uid))
    .map(Number)
    .filter((uid) => uid >= 1000 && uid < 60000);
  const distinct = [...new Set(users)];
  if (distinct.length === 0)
    return "no person's login is present on this machine";
  if (distinct.length > 1)
    return "more than one person has a login on this machine";
  const current = process.getuid?.();
  if (current !== undefined && current !== 0 && distinct[0] !== current)
    return "the only login here belongs to another person";
  return undefined;
}

function agentCliProblem(): string | undefined {
  const programs = harnesses()
    .filter(
      (harness) =>
        harness.runtime === CLAUDE_CODE_RUNTIME ||
        harness.runtime === CODEX_RUNTIME,
    )
    .map((harness) => which(harness.program));
  const found = programs.find((one): one is string => one !== undefined);
  if (found === undefined)
    return "Claude Code or Codex is not on PATH at a root-owned path";
  const problem = rootOwnedProblem(found);
  return problem === undefined
    ? undefined
    : `Claude Code or Codex is not at a root-owned path: ${problem}`;
}

function readTailscaleLogin(users: unknown, userId: unknown): string {
  if (!isRecord(users) || userId === undefined) return "installer";
  const user = users[String(userId)];
  if (!isRecord(user)) return "installer";
  return typeof user.LoginName === "string" && user.LoginName
    ? user.LoginName
    : "installer";
}

export function readTailscale(runner: Runner): TailscaleInfo {
  const ran = runner(["tailscale", "status", "--json"], { timeoutMs: 15_000 });
  if (ran.exitCode !== 0)
    throw new HubInstallError(
      `Tailscale is not up: ${ran.stderr.trim() || "status failed"}`,
    );
  let status: unknown;
  try {
    status = JSON.parse(ran.stdout);
  } catch {
    throw new HubInstallError("Tailscale status is not valid JSON");
  }
  if (!isRecord(status)) throw new HubInstallError("Tailscale status is empty");
  if (status.BackendState !== "Running")
    throw new HubInstallError("Tailscale is not up");
  if (!isRecord(status.Self))
    throw new HubInstallError("Tailscale did not name this machine");
  if (typeof status.Self.DNSName !== "string" || !status.Self.DNSName)
    throw new HubInstallError("Tailscale gave this machine no name");
  const dnsName = status.Self.DNSName.replace(/\.$/, "").toLowerCase();
  return {
    dnsName,
    login: readTailscaleLogin(status.User, status.Self.UserID),
    dashboardOrigin: dashboardOriginFor(dnsName),
  };
}

function existingInstall(layout: HubInstallLayout): boolean {
  const marker = lstatSync(layout.marker, { throwIfNoEntry: false });
  if (marker === undefined) {
    const paths = pathsOf(layout);
    return lstatSync(paths.hubConfig, { throwIfNoEntry: false }) !== undefined;
  }
  if (!marker.isFile() || marker.isSymbolicLink() || marker.uid !== 0)
    throw new HubInstallError(
      `${layout.marker} is not a root-owned install marker`,
    );
  if (!readFileSync(layout.marker, "utf8").startsWith(INSTALL_MARKER_TEXT))
    throw new HubInstallError(
      `${layout.marker} belongs to another installation`,
    );
  return true;
}

function portAvailable(port: number): boolean {
  try {
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port,
      socket: {
        data() {
          // The probe accepts no data.
        },
        open() {
          // The probe only checks the bind.
        },
      },
    });
    server.stop(true);
    return true;
  } catch (error) {
    swallow(error, `loopback port ${port} is already in use`);
    return false;
  }
}

function homeConflict(
  home: string,
  accountExists: boolean,
  existing: boolean,
): string | undefined {
  if (existing || accountExists) return undefined;
  const stat = lstatSync(home, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  let empty = false;
  try {
    empty = stat.isDirectory() && readdirSync(home).length === 0;
  } catch (error) {
    swallow(error, `${home} cannot be read during preflight`);
    empty = false;
  }
  return empty ? undefined : `${home} exists without this installer's marker`;
}

function unitsConflict(paths: HubInstallPaths): string | undefined {
  for (const unit of [paths.hubUnit, paths.frontUnit, paths.tmpfiles]) {
    const stat = lstatSync(unit, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (!stat.isFile() || stat.isSymbolicLink())
      return `${unit} is not a file this installer owns`;
    if (
      !readFileSync(unit, "utf8").startsWith("# Installed by jig hub-install")
    )
      return `${unit} already exists and belongs to another installation`;
  }
  return undefined;
}

function portsConflict(existing: boolean): string | undefined {
  if (existing) return undefined;
  for (const [port, name] of [
    [DEFAULT_PORTS.webhooks, "webhooks"],
    [DEFAULT_PORTS.host, "host"],
  ] as const)
    if (!portAvailable(port))
      return `The ${name} port ${port} is already in use`;
  return undefined;
}

function serveConflict(
  runner: Runner,
  paths: HubInstallPaths,
): string | undefined {
  const serve = runner(["tailscale", "serve", "status", "--json"], {
    timeoutMs: 30_000,
  });
  if (serve.exitCode !== 0)
    return `cannot read the Tailscale Serve status: ${serve.stderr.trim()}`;
  const state = serveState(serve.stdout, paths.frontSocket, DASHBOARD_PORT);
  return state.state === "conflict" ? state.reason : undefined;
}

export function conflictChecks(
  runner: Runner,
  layout: HubInstallLayout,
  paths: HubInstallPaths,
  existing: boolean,
  markerOwner = 0,
): string | undefined {
  const accounts = readAccounts(runner, layout);
  const accountIssue = accountsProblem(layout, accounts, markerOwner);
  if (accountIssue !== undefined) return accountIssue;
  const conflict =
    homeConflict(layout.hubHome, accounts.hub !== undefined, existing) ??
    homeConflict(layout.agentsHome, accounts.agents !== undefined, existing) ??
    unitsConflict(paths) ??
    portsConflict(existing) ??
    serveConflict(runner, paths);
  if (conflict !== undefined) return conflict;
  if (existing) {
    const config = readJson(paths.hubConfig);
    if (config !== undefined) existingPorts(config);
  }
  return undefined;
}

function lockHeld(runner: Runner, layout: HubInstallLayout): boolean {
  const ran = runner(["flock", "--nonblock", layout.lockFile, "true"], {
    timeoutMs: 5_000,
  });
  if (ran.exitCode === 0) return false;
  if (/No such file|Permission denied/i.test(ran.stderr)) return false;
  return true;
}

function firstToolProblem(
  runner: Runner,
  skipAgentCli: boolean,
): string | undefined {
  const toolProblems = [
    systemdProblem(runner),
    requires("sudo"),
    requires("bun"),
    requires("git"),
    requires("gh"),
    requires("openssl"),
    bubblewrapProblem(runner),
    skipAgentCli ? undefined : agentCliProblem(),
  ];
  return toolProblems.find((problem) => problem !== undefined);
}

export function checkMachine(options: {
  readonly layout: HubInstallLayout;
  readonly runner?: Runner;
  readonly skipAgentCli?: boolean;
}): MachineReport {
  const runner = options.runner ?? runCommand;
  const layout = options.layout;
  const paths = pathsOf(layout);
  const checks: MachineCheck[] = [];
  const add = (name: string, detail: string) =>
    checks.push({ name, ok: true, detail });
  const fail = (name: string, detail: string): never => {
    checks.push({ name, ok: false, detail });
    throw new HubInstallError(detail);
  };

  if (process.platform !== "linux")
    fail("system", "The hub installer requires Linux");
  const badTool = firstToolProblem(runner, options.skipAgentCli === true);
  if (badTool !== undefined) fail("tools", badTool);
  add(
    "tools",
    "Linux with systemd, sudo, bun, git, gh, openssl, bubblewrap, the agent CLI",
  );

  if (lockHeld(runner, layout))
    fail("concurrent", "Another hub installer is running on this machine");

  const existing = existingInstall(layout);
  const conflict = conflictChecks(runner, layout, paths, existing);
  if (conflict !== undefined) fail("conflicts", conflict);
  const login = loginProblem(runner);
  if (login !== undefined) fail("login", login);
  add(
    "sign-in",
    existing
      ? "only the installing person has a login here; reusing this installation"
      : `only the installing person has a login here; ports ${DEFAULT_PORTS.webhooks} and ${DEFAULT_PORTS.host} are available`,
  );

  const tailscale = readTailscale(runner);
  add(
    "tailscale",
    `Tailscale is up: the dashboard will be ${tailscale.dashboardOrigin}`,
  );
  return { checks, tailscale, existing };
}

export function preflight(options: {
  readonly layout: HubInstallLayout;
  readonly runner?: Runner;
  readonly skipAgentCli?: boolean;
}): MachineReport {
  return checkMachine(options);
}
