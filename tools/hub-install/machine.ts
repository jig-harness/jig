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
import { harnesses } from "../../plugin/shared/agent-harness/index.ts";
import {
  CLAUDE_CODE_RUNTIME,
  CODEX_RUNTIME,
} from "../../plugin/shared/agent-harness/port.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { type Runner, runCommand } from "./commands.ts";
import { accountsProblem, readAccounts } from "./accounts.ts";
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

function rootOwnedProblem(path: string): string | undefined {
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
  if (stat.uid !== 0 || (stat.mode & 0o022) !== 0)
    return `${real} is not owned by root and protected from other writers`;
  for (let at = dirname(real); ; at = dirname(at)) {
    const parent = statSync(at);
    const sticky = (parent.mode & 0o1000) !== 0;
    if (
      (parent.uid !== 0 && !sticky) ||
      ((parent.mode & 0o022) !== 0 && !sticky)
    )
      return `${at} can be changed by another account`;
    if (at === dirname(at)) return undefined;
  }
}

function requires(name: string): string | undefined {
  const found = which(name);
  if (found === undefined) return `${name} is not on PATH`;
  if (name === "bwrap" && rootOwnedProblem(found) !== undefined)
    return rootOwnedProblem(found);
  return undefined;
}

function systemdProblem(runner: Runner): string | undefined {
  const stat = lstatSync("/run/systemd/system", { throwIfNoEntry: false });
  if (stat === undefined || !stat.isDirectory())
    return "systemd is not running on this machine";
  const version = runner(["systemctl", "--version"], { timeoutMs: 10_000 });
  if (version.exitCode !== 0) return "systemctl cannot be read";
  return undefined;
}

function bubblewrapProblem(runner: Runner): string | undefined {
  const found = which("bwrap");
  if (found === undefined) return "bubblewrap is not on PATH";
  const ran = runner(
    [
      found,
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
  if (typeof status !== "object" || status === null)
    throw new HubInstallError("Tailscale status is empty");
  const record = status as Record<string, unknown>;
  if (record.BackendState !== "Running")
    throw new HubInstallError("Tailscale is not up");
  const self = record.Self;
  if (typeof self !== "object" || self === null)
    throw new HubInstallError("Tailscale did not name this machine");
  const selfRecord = self as Record<string, unknown>;
  if (typeof selfRecord.DNSName !== "string" || !selfRecord.DNSName)
    throw new HubInstallError("Tailscale gave this machine no name");
  let login = "installer";
  const userId = selfRecord.UserID;
  const users = record.User;
  if (typeof users === "object" && users !== null && userId !== undefined) {
    const user = (users as Record<string, unknown>)[String(userId)];
    if (typeof user === "object" && user !== null) {
      const name = (user as Record<string, unknown>).LoginName;
      if (typeof name === "string" && name) login = name;
    }
  }
  const dnsName = selfRecord.DNSName.replace(/\.$/, "").toLowerCase();
  return {
    dnsName,
    login,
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

function conflictChecks(
  runner: Runner,
  layout: HubInstallLayout,
  paths: HubInstallPaths,
  existing: boolean,
): string | undefined {
  const accounts = readAccounts(runner, layout);
  if (accounts.hub !== undefined || accounts.agents !== undefined) {
    if (accounts.hub === undefined || accounts.agents === undefined)
      return "only one of this installer's accounts exists";
    return accountsProblem({
      hub: accounts.hub,
      agents: accounts.agents,
    });
  }
  const hubHome = lstatSync(layout.hubHome, { throwIfNoEntry: false });
  if (hubHome !== undefined && !existing) {
    let empty = false;
    try {
      empty = hubHome.isDirectory() && readdirSync(layout.hubHome).length === 0;
    } catch {
      empty = false;
    }
    if (!empty)
      return `${layout.hubHome} exists without this installer's marker`;
  }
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
  if (!existing) {
    for (const [port, name] of [
      [DEFAULT_PORTS.webhooks, "webhooks"],
      [DEFAULT_PORTS.host, "host"],
    ] as const)
      if (!portAvailable(port))
        return `The ${name} port ${port} is already in use`;
  }
  const serve = runner(["tailscale", "serve", "status", "--json"], {
    timeoutMs: 30_000,
  });
  if (serve.exitCode !== 0)
    return `cannot read the Tailscale Serve status: ${serve.stderr.trim()}`;
  const state = serveState(serve.stdout, paths.frontSocket, DASHBOARD_PORT);
  if (state.state === "conflict") return state.reason;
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
  const toolProblems = [
    ["systemd", systemdProblem(runner)],
    ["sudo", requires("sudo")],
    ["bun", requires("bun")],
    ["git", requires("git")],
    ["gh", requires("gh")],
    ["openssl", requires("openssl")],
    ["bubblewrap", bubblewrapProblem(runner)],
    ["agent CLI", options.skipAgentCli ? undefined : agentCliProblem()],
  ] as const;
  const badTool = toolProblems.find(([, problem]) => problem !== undefined);
  if (badTool !== undefined) fail("tools", badTool[1] ?? "");
  add(
    "tools",
    "Linux with systemd, sudo, bun, git, gh, openssl, bubblewrap, the agent CLI",
  );

  if (lockHeld(runner, layout))
    fail("concurrent", "Another hub installer is running on this machine");

  let existing: boolean;
  try {
    existing = existingInstall(layout);
  } catch (error) {
    throw new HubInstallError(
      error instanceof Error ? error.message : String(error),
    );
  }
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

  let tailscale: TailscaleInfo;
  try {
    tailscale = readTailscale(runner);
  } catch (error) {
    throw new HubInstallError(
      error instanceof Error ? error.message : String(error),
    );
  }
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
