// Scope: the read-only checks before the installer changes anything. A
// machine that cannot keep the hub's account, service and private boundary
// intact is refused here, before ports are checked or a build starts.
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { isRecord } from "../../lib/record.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import {
  accountAt,
  type Accounts,
  accountsProblem,
  readAccounts,
} from "./accounts.ts";
import { ownedRegularFile, type Runner, runCommand } from "./commands.ts";
import { dashboardOriginFor, existingPorts, readJson } from "./config.ts";
import {
  AGENTS_USER,
  DASHBOARD_PORT,
  DEFAULT_PORTS,
  HUB_USER,
  INSTALL_MARKER_TEXT,
  type HubInstallLayout,
  type HubInstallPaths,
  pathsOf,
} from "./layout.ts";
import {
  BUBBLEWRAP,
  bubblewrapProblem,
  checkPrograms,
  SYSTEM_TOOLS,
  systemdProblem,
  systemToolProblem,
  which,
} from "./machine-tools.ts";
import { readOwnedUnit, serveState } from "./services.ts";
import { HubInstallError } from "./staging.ts";

export { BUBBLEWRAP, bubblewrapProblem } from "./machine-tools.ts";

/** Stands in for the login where Tailscale names none. It is nobody's. */
export const UNNAMED_LOGIN = "installer";

export interface TailscaleInfo {
  readonly dnsName: string;
  readonly login: string;
  /** Whether the machine has a tag. It then belongs to no person. */
  readonly tagged: boolean;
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
  readonly agents: readonly string[];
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

function readTailscaleLogin(users: unknown, userId: unknown): string {
  if (!isRecord(users) || userId === undefined) return UNNAMED_LOGIN;
  const user = users[String(userId)];
  if (!isRecord(user)) return UNNAMED_LOGIN;
  return typeof user.LoginName === "string" && user.LoginName
    ? user.LoginName
    : UNNAMED_LOGIN;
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
    tagged: Array.isArray(status.Self.Tags) && status.Self.Tags.length > 0,
    dashboardOrigin: dashboardOriginFor(dnsName),
  };
}

function existingInstall(layout: HubInstallLayout): boolean {
  const marker = lstatSync(layout.marker, { throwIfNoEntry: false });
  if (marker === undefined) {
    const paths = pathsOf(layout);
    return lstatSync(paths.hubConfig, { throwIfNoEntry: false }) !== undefined;
  }
  if (!ownedRegularFile(marker, 0, 0o644))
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

type Check = (
  name: string,
  probe: () => string | undefined,
  remedy: string,
) => void;

function checkConflicts(
  runner: Runner,
  layout: HubInstallLayout,
  paths: HubInstallPaths,
  accounts: Partial<Accounts>,
  existing: boolean,
  checkServe: boolean,
  markerOwner: number,
  check: Check,
): void {
  for (const [kind, home] of [
    ["hub", layout.hubHome],
    ["agents", layout.agentsHome],
  ] as const) {
    check(
      home,
      () => homeConflict(home, accounts[kind] !== undefined, existing),
      "Ask the owner to resolve the existing directory before using this layout.",
    );
    const account = accounts[kind];
    if (account !== undefined)
      check(
        account.name,
        () => accountsProblem(layout, { [kind]: account }, markerOwner),
        "Ask the owner to resolve the account or ownership marker conflict before installing.",
      );
  }
  for (const unit of [paths.hubUnit, paths.frontUnit, paths.tmpfiles]) {
    check(
      unit,
      () => {
        readOwnedUnit(unit, markerOwner);
        return undefined;
      },
      "Ask the owner to resolve the conflicting systemd file before reinstalling.",
    );
  }
  if (!existing) {
    for (const [name, port] of Object.entries(DEFAULT_PORTS)) {
      check(
        `${name} port ${port}`,
        () => (portAvailable(port) ? undefined : "already in use"),
        "Ask the owner to free the loopback port.",
      );
    }
  } else {
    check(
      "Hub configuration",
      () => {
        const config = readJson(paths.hubConfig);
        if (config !== undefined) existingPorts(config);
        return undefined;
      },
      "Repair the installed hub configuration before reinstalling.",
    );
  }
  if (checkServe)
    check(
      "Tailscale Serve",
      () => serveConflict(runner, paths),
      `Ask the network owner to leave HTTPS port ${DASHBOARD_PORT} free or routed privately to ${paths.frontSocket}, with Funnel off.`,
    );
}

export function conflictChecks(
  runner: Runner,
  layout: HubInstallLayout,
  paths: HubInstallPaths,
  existing: boolean,
  markerOwner = 0,
): string | undefined {
  const problems: string[] = [];
  const accounts = readAccounts(runner, layout);
  checkConflicts(
    runner,
    layout,
    paths,
    accounts,
    existing,
    true,
    markerOwner,
    (_name, probe) => {
      try {
        const problem = probe();
        if (problem !== undefined) problems.push(problem);
      } catch (error) {
        problems.push((error as Error).message);
      }
    },
  );
  return problems[0];
}

function lockProblem(
  runner: Runner,
  { lockFile }: HubInstallLayout,
): string | undefined {
  const stat = lstatSync(lockFile, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0)
    return `${lockFile} is not a protected lock file`;
  // flock on a filename can create it. Open an existing file for reading.
  const ran = runner(
    ["/bin/sh", "-c", 'exec flock --nonblock 9 9<"$1"', "check", lockFile],
    { timeoutMs: 5_000 },
  );
  if (ran.exitCode !== 0)
    return ran.stderr.trim() || "another hub installer is running";
  return undefined;
}

function localAccounts(
  runner: Runner,
  layout: HubInstallLayout,
  check: Check,
): Partial<Accounts> {
  const local: Runner = (args, options) => {
    const ran = runner(["getent", "-s", "files", ...args.slice(1)], options);
    if (ran.exitCode !== 0 && ran.exitCode !== 2)
      throw new HubInstallError(
        "cannot query the local account database with getent",
      );
    return ran;
  };
  let hub: Accounts["hub"] | undefined;
  let agents: Accounts["agents"] | undefined;
  const remedy =
    "Ask the owner to resolve the local service account before installing.";
  // The installer creates local accounts. Do not query network name services here.
  check(
    HUB_USER,
    () => {
      hub = accountAt(local, HUB_USER, layout.hubHome);
      return undefined;
    },
    remedy,
  );
  check(
    AGENTS_USER,
    () => {
      agents = accountAt(local, AGENTS_USER, layout.agentsHome);
      return undefined;
    },
    remedy,
  );
  return {
    ...(hub === undefined ? {} : { hub }),
    ...(agents === undefined ? {} : { agents }),
  };
}

function checkSystemTools(
  runner: Runner,
  add: (name: string, problem: string | undefined) => void,
  check: Check,
): void {
  for (const [name, remedy] of Object.entries(SYSTEM_TOOLS)) {
    const problem = systemToolProblem(name);
    if (problem !== undefined) add(name, `${problem}. ${remedy}`);
  }
  check(
    "systemd",
    () => systemdProblem(runner),
    "Boot Linux with systemd and its login manager, or repair the systemd installation.",
  );
  if (which("cp") !== undefined)
    check(
      "cp",
      () =>
        runner(["cp", "--reflink=auto", "--version"], { timeoutMs: 5_000 })
          .exitCode === 0
          ? undefined
          : "does not support --reflink=auto",
      SYSTEM_TOOLS.cp,
    );
  if (which("loginctl") !== undefined)
    check(
      "Installer login",
      () => loginProblem(runner),
      "Sign in as the checkout owner and close other people's sessions.",
    );
}

export function checkMachine(options: {
  readonly layout: HubInstallLayout;
  readonly runner?: Runner;
  readonly agent?: string | undefined;
}): MachineReport {
  const runner = options.runner ?? runCommand;
  const { layout } = options;
  const paths = pathsOf(layout);
  const problems: string[] = [];
  const add = (name: string, problem: string | undefined) => {
    if (problem !== undefined) problems.push(`  - ${name}: ${problem}`);
  };
  const check: Check = (name, probe, remedy) => {
    try {
      const problem = probe();
      if (problem !== undefined) add(name, `${problem}. ${remedy}`);
    } catch (error) {
      add(name, `${(error as Error).message}. ${remedy}`);
    }
  };

  if (process.platform !== "linux")
    throw new HubInstallError(
      "The hub installer requires Linux. Use a Linux machine with systemd.",
    );
  checkSystemTools(runner, add, check);
  if (which("flock") !== undefined)
    check(
      "Installer lock",
      () => lockProblem(runner, layout),
      "Wait for the other installer, or ask the owner to inspect the lock.",
    );
  let existing = true;
  check(
    "Install marker",
    () => {
      existing = existingInstall(layout);
      return undefined;
    },
    "Ask the owner to resolve the conflicting install marker before reinstalling.",
  );
  const accounts =
    which("getent") === undefined ? {} : localAccounts(runner, layout, check);

  const { agents, canUseAccounts } = checkPrograms(
    runner,
    accounts,
    options.agent,
    add,
  );
  const canSwitch =
    canUseAccounts && systemToolProblem("runuser") === undefined;
  const account = canSwitch ? accounts.agents : undefined;
  add("Agent isolation", bubblewrapProblem(runner, BUBBLEWRAP, 0, account));

  let tailscale: TailscaleInfo | undefined;
  const hasTailscale = which("tailscale") !== undefined;
  if (hasTailscale) {
    check(
      "Tailscale",
      () => {
        tailscale = readTailscale(runner);
        return undefined;
      },
      "Start tailscaled, connect this machine with tailscale up, and check its private DNS name.",
    );
  } else {
    add(
      "Tailscale",
      "missing from PATH. Install Tailscale, start tailscaled, and connect this machine with tailscale up.",
    );
  }
  checkConflicts(
    runner,
    layout,
    paths,
    accounts,
    existing,
    hasTailscale,
    0,
    check,
  );
  if (problems.length > 0 || tailscale === undefined)
    throw new HubInstallError(`The Hub installer needs these prerequisites:
${problems.join("\n")}`);
  return {
    checks: [
      {
        name: "tools",
        ok: true,
        detail: `required programs and agent isolation are available${
          account === undefined
            ? ` (isolation checked as you, and again as ${AGENTS_USER} once the installer has made that account)`
            : ""
        }`,
      },
      {
        name: "machine",
        ok: true,
        detail: existing
          ? "reusing this installation"
          : "service paths and ports are available",
      },
      {
        name: "tailscale",
        ok: true,
        detail: `Tailscale is up: the dashboard will be ${tailscale.dashboardOrigin}`,
      },
    ],
    tailscale,
    existing,
    agents,
  };
}
