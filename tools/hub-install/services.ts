// Scope: the root-owned systemd units, the private runtime directory on
// boot, and the private Tailscale Serve route to the front's Unix socket.
// A unit or route that belongs to another installation is refused, never
// replaced; a rerun keeps the matching ones and repairs what is missing.
import { lstatSync, readFileSync } from "node:fs";
import { isRecord } from "../../lib/record.ts";
import {
  mustRun,
  ownedRegularFile,
  type Runner,
  writeWhole,
} from "./commands.ts";
import {
  DASHBOARD_PORT,
  HUB_USER,
  type HubInstallLayout,
  type HubInstallPaths,
} from "./layout.ts";
import { HubInstallError } from "./staging.ts";

export const UNIT_MARKER = "# Installed by jig hub-install\n";

function unitQuoted(argument: string): string {
  if (/[\r\n\0]/.test(argument))
    throw new HubInstallError(
      "A unit value cannot contain a line break or NUL",
    );
  return `"${argument
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%")
    .replaceAll("$", "$$$$")}"`;
}

function unitLine(argument: string): string {
  if (/[\r\n\0]/.test(argument))
    throw new HubInstallError(
      "A unit value cannot contain a line break or NUL",
    );
  return argument.replaceAll("%", "%%");
}

export interface UnitCommand {
  readonly bun: string;
  readonly installed: string;
  readonly layout: HubInstallLayout;
  readonly paths: HubInstallPaths;
}

export function execStart(
  input: Pick<UnitCommand, "bun">,
  program: string,
  args: readonly string[],
): string {
  return [input.bun, "--no-env-file", "--no-install", program, ...args]
    .map(unitQuoted)
    .join(" ");
}

export function hubUnit(input: UnitCommand): string {
  const { installed, layout, paths } = input;
  return `${UNIT_MARKER}[Unit]
Description=${unitLine("Jig Hub")}
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=${HUB_USER}
Group=${HUB_USER}
WorkingDirectory=${unitLine(`${installed}/hub`)}
Environment=${unitQuoted(`HOME=${layout.hubHome}`)}
Environment=${unitQuoted(`XDG_RUNTIME_DIR=${layout.runDir}`)}
ExecStart=${execStart(input, `${installed}/hub/main.js`, [
    "start",
    paths.hubConfig,
  ])}
Restart=on-failure
RestartSec=2
TimeoutStopSec=30
KillSignal=SIGTERM
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths=${unitLine(`${layout.hubHome} ${layout.runDir}`)}
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
CapabilityBoundingSet=

[Install]
WantedBy=multi-user.target
`;
}

export function frontUnit(input: UnitCommand): string {
  const { installed, layout, paths } = input;
  return `${UNIT_MARKER}[Unit]
Description=${unitLine("Jig dashboard front")}
Wants=network-online.target
After=network-online.target tailscaled.service jig-hub.service

[Service]
Type=simple
User=${HUB_USER}
Group=${HUB_USER}
WorkingDirectory=${unitLine(`${installed}/front`)}
Environment=${unitQuoted(`HOME=${layout.hubHome}`)}
Environment=${unitQuoted(`XDG_RUNTIME_DIR=${layout.runDir}`)}
ExecStart=${execStart(input, `${installed}/front/main.js`, [
    "start",
    paths.frontConfig,
  ])}
Restart=on-failure
RestartSec=2
TimeoutStopSec=15
KillSignal=SIGTERM
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths=${unitLine(layout.runDir)}
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
CapabilityBoundingSet=

[Install]
WantedBy=multi-user.target
`;
}

export function tmpfilesEntry(layout: HubInstallLayout): string {
  return `${UNIT_MARKER}d ${unitLine(layout.runDir)} 0700 ${HUB_USER} ${HUB_USER} -\n`;
}

/** Read a unit the installer can later keep or update. */
export function readOwnedUnit(path: string, owner: number): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  if (!ownedRegularFile(stat, owner, 0o644))
    throw new HubInstallError(
      `${path} is not a root-owned unit file this installer owns`,
    );
  const existing = readFileSync(path, "utf8");
  if (!existing.startsWith(UNIT_MARKER))
    throw new HubInstallError(
      `${path} already exists and belongs to another installation`,
    );
  return existing;
}

export function writeOwnedFile(
  path: string,
  text: string,
  owner: number,
): void {
  if (readOwnedUnit(path, owner) === text) return;
  writeWhole(path, text, {
    mode: 0o644,
    uid: owner,
    gid: owner === 0 ? 0 : (process.getgid?.() ?? 0),
  });
}

export function writeUnits(input: UnitCommand): void {
  const owner = process.getuid?.() ?? 0;
  writeOwnedFile(input.paths.hubUnit, hubUnit(input), owner);
  writeOwnedFile(input.paths.frontUnit, frontUnit(input), owner);
  writeOwnedFile(input.paths.tmpfiles, tmpfilesEntry(input.layout), owner);
}

export function reloadAndEnable(runner: Runner): void {
  mustRun(runner, ["systemctl", "daemon-reload"], "Reloading systemd units", {
    timeoutMs: 60_000,
  });
  mustRun(
    runner,
    ["systemctl", "enable", "jig-hub.service", "jig-front.service"],
    "Enabling the Jig services",
    { timeoutMs: 60_000 },
  );
}

export function startUnit(runner: Runner, unit: string): void {
  mustRun(runner, ["systemctl", "start", unit], `Starting ${unit}`, {
    timeoutMs: 60_000,
  });
}

/** Start a unit, or have a running one read its changed settings. */
export function restartUnit(runner: Runner, unit: string): void {
  mustRun(runner, ["systemctl", "restart", unit], `Restarting ${unit}`, {
    timeoutMs: 60_000,
  });
}

export function stopUnit(runner: Runner, unit: string): void {
  mustRun(runner, ["systemctl", "stop", unit], `Stopping ${unit}`, {
    timeoutMs: 60_000,
  });
}

export type ServeState =
  | { readonly state: "absent" }
  | { readonly state: "configured" }
  | { readonly state: "conflict"; readonly reason: string };

function exposesPublic(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const [key, field] of Object.entries(value)) {
    if (/funnel/i.test(key)) {
      if (field === true) return true;
      if (isRecord(field) && Object.values(field).some((one) => one === true))
        return true;
    }
    if (exposesPublic(field)) return true;
  }
  return false;
}

function webEntryMatches(entry: unknown, target: string): boolean {
  if (!isRecord(entry) || !isRecord(entry.Handlers)) return false;
  const handlers = Object.values(entry.Handlers);
  return (
    handlers.length > 0 &&
    handlers.every((handler) => isRecord(handler) && handler.Proxy === target)
  );
}

function webServeState(
  web: unknown,
  target: string,
  port: number,
): ServeState | undefined {
  if (!isRecord(web)) return undefined;
  const portText = String(port);
  let configured = false;
  for (const [name, entry] of Object.entries(web)) {
    if (!name.endsWith(`:${portText}`) && name !== portText) continue;
    if (!webEntryMatches(entry, target))
      return {
        state: "conflict",
        reason: `Tailscale Serve already uses port ${port}`,
      };
    configured = true;
  }
  return configured ? { state: "configured" } : undefined;
}

function tcpServeConflict(
  tcp: unknown,
  port: number,
  configured: boolean,
): ServeState | undefined {
  const portText = String(port);
  if (!isRecord(tcp) || !Object.hasOwn(tcp, portText)) return undefined;
  const entry = tcp[portText];
  if (!isRecord(entry) || entry.HTTPS !== true)
    return {
      state: "conflict",
      reason: `Tailscale Serve already uses port ${port} without HTTPS`,
    };
  if (!configured)
    return {
      state: "conflict",
      reason: `Tailscale Serve already uses port ${port}`,
    };
  return undefined;
}

/** What a `tailscale serve status --json` answer says about our route. */
export function serveState(
  text: string,
  socketPath: string,
  port: number = DASHBOARD_PORT,
): ServeState {
  const trimmed = text.trim();
  if (trimmed === "" || trimmed === "{}" || trimmed === "null")
    return { state: "absent" };
  let status: unknown;
  try {
    status = JSON.parse(trimmed);
  } catch {
    return /Funnel on|funnel/i.test(trimmed)
      ? { state: "conflict", reason: "Tailscale Funnel is enabled" }
      : {
          state: "conflict",
          reason: "Tailscale Serve answered unknown status",
        };
  }
  if (exposesPublic(status))
    return { state: "conflict", reason: "Tailscale Funnel is enabled" };
  if (!isRecord(status)) return { state: "absent" };
  const web = webServeState(status.Web, `unix:${socketPath}`, port);
  if (web?.state === "conflict") return web;
  const configured = web?.state === "configured";
  const tcp = tcpServeConflict(status.TCP, port, configured);
  if (tcp !== undefined) return tcp;
  return configured ? { state: "configured" } : { state: "absent" };
}

export function configureServe(
  runner: Runner,
  paths: HubInstallPaths,
  port: number = DASHBOARD_PORT,
): void {
  const before = runner(["tailscale", "serve", "status", "--json"], {
    timeoutMs: 30_000,
  });
  if (before.exitCode !== 0)
    throw new HubInstallError(
      `Reading the Tailscale Serve status failed: ${before.stderr.trim()}`,
    );
  const state = serveState(before.stdout, paths.frontSocket, port);
  if (state.state === "conflict") throw new HubInstallError(state.reason);
  if (state.state === "configured") return;
  mustRun(
    runner,
    [
      "tailscale",
      "serve",
      "--bg",
      `--https=${port}`,
      `unix:${paths.frontSocket}`,
    ],
    "Configuring Tailscale Serve",
    { timeoutMs: 60_000 },
  );
  const after = runner(["tailscale", "serve", "status", "--json"], {
    timeoutMs: 30_000,
  });
  if (after.exitCode !== 0)
    throw new HubInstallError(
      `Reading the Tailscale Serve status failed: ${after.stderr.trim()}`,
    );
  const verified = serveState(after.stdout, paths.frontSocket, port);
  if (verified.state !== "configured")
    throw new HubInstallError(
      verified.state === "conflict"
        ? verified.reason
        : "Tailscale Serve did not keep the private front route",
    );
}
