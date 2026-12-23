// Scope: where the single-machine hub installer puts the accounts' files,
// its service units, private runtime directory and Tailscale Serve route.
// Everything here is host-specific; packages/hub and packages/front only know
// the paths this file writes into their configuration.
import { join } from "node:path";

export const HUB_USER = "jig-hub";
export const AGENTS_USER = "jig-agents";
export const DASHBOARD_PORT = 8450;
export const DEFAULT_PORTS = { webhooks: 8080, host: 8081 } as const;
export const ACCOUNT_MARKER_TEXT = "jig-hub-install\n";
export const INSTALL_MARKER_TEXT = "jig-hub-install\n";
export const STAGING_PREFIX = ".jig-install-";

export interface HubInstallLayout {
  readonly installRoot: string;
  readonly etcDir: string;
  readonly hubHome: string;
  readonly agentsHome: string;
  readonly runDir: string;
  readonly systemdDir: string;
  readonly tmpfilesDir: string;
  readonly lockFile: string;
  readonly marker: string;
}

export const DEFAULT_LAYOUT: HubInstallLayout = {
  installRoot: "/opt/jig",
  etcDir: "/etc/jig",
  hubHome: "/var/lib/jig-hub",
  agentsHome: "/var/lib/jig-agents",
  runDir: "/run/jig-hub",
  systemdDir: "/etc/systemd/system",
  tmpfilesDir: "/etc/tmpfiles.d",
  lockFile: "/run/jig-hub-install/install.lock",
  marker: "/etc/jig/hub-install",
};

/** Root-owned ownership marker for one installer-managed account, kept in
 * `etcDir` so unprivileged preflight can verify it without entering `0700` homes. */
export function accountMarkerPath(
  layout: HubInstallLayout,
  name: string,
): string {
  return join(layout.etcDir, `account-${name}`);
}

export function layoutWith(
  overrides: Partial<HubInstallLayout> = {},
): HubInstallLayout {
  return { ...DEFAULT_LAYOUT, ...overrides };
}

export interface HubInstallPaths {
  readonly hubConfig: string;
  readonly frontConfig: string;
  readonly database: string;
  readonly recoveryLog: string;
  readonly signingKey: string;
  readonly frontSecret: string;
  readonly webhookSecret: string;
  readonly feedSocket: string;
  readonly frontSocket: string;
  readonly hubUnit: string;
  readonly frontUnit: string;
  readonly tmpfiles: string;
}

export function pathsOf(layout: HubInstallLayout): HubInstallPaths {
  return {
    hubConfig: join(layout.etcDir, "hub.json"),
    frontConfig: join(layout.etcDir, "front.json"),
    database: join(layout.hubHome, "hub.sqlite"),
    recoveryLog: join(layout.hubHome, "recovery.sqlite"),
    signingKey: join(layout.hubHome, "hub-signing-key.pem"),
    frontSecret: join(layout.hubHome, "front-secret"),
    webhookSecret: join(layout.hubHome, "webhook-secret"),
    feedSocket: join(layout.runDir, "feed.sock"),
    frontSocket: join(layout.runDir, "front.sock"),
    hubUnit: join(layout.systemdDir, "jig-hub.service"),
    frontUnit: join(layout.systemdDir, "jig-front.service"),
    tmpfiles: join(layout.tmpfilesDir, "jig-hub.conf"),
  };
}
