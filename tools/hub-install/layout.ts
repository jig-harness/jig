// Scope: where the single-machine hub installer puts the accounts' files,
// its service units, private runtime directory and Tailscale Serve route.
// Everything here is host-specific; packages/hub and packages/front only know
// the paths this file writes into their configuration.
import { join } from "node:path";
import { CODEX_NAME } from "../../plugin/shared/agent-harness/codex.ts";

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
  readonly oidcClientSecret: string;
  readonly feedSocket: string;
  readonly authSocket: string;
  readonly frontSocket: string;
  readonly hubUnit: string;
  readonly frontUnit: string;
  readonly tmpfiles: string;
  readonly hubReadToken: string;
  readonly dispatcherDir: string;
  readonly dispatcherReadToken: string;
  readonly publishToken: string;
  readonly hostConfig: string;
  readonly publisherConfig: string;
  readonly agentEnv: string;
  readonly codexHome: string;
  readonly harnessHome: string;
  readonly harnessInstallation: string;
  readonly clonesDir: string;
  readonly hubToken: string;
  readonly sourceToken: string;
  readonly dispatcherToken: string;
  readonly readToken: string;
  readonly publisherToken: string;
  readonly agentsHostConfig: string;
  readonly publishConfig: string;
  readonly publisherFile: string;
  readonly agentEnvFile: string;
  readonly environmentFile: string;
  readonly codexHomeDir: string;
  readonly cloneRoot: string;
  readonly stateDir: string;
}

export function pathsOf(layout: HubInstallLayout): HubInstallPaths {
  const hubReadToken = join(layout.hubHome, "github-token");
  const dispatcherDir = join(layout.agentsHome, ".jig", "dispatcher");
  const dispatcherReadToken = join(dispatcherDir, "github-read-token");
  const publishToken = join(dispatcherDir, "publish-token");
  const hostConfig = join(layout.agentsHome, "host.json");
  const publisherConfig = join(dispatcherDir, "publisher.json");
  const agentEnv = join(dispatcherDir, "agent.env");
  const codexHome = join(dispatcherDir, CODEX_NAME);
  const clonesDir = join(layout.agentsHome, "clones");
  return {
    hubConfig: join(layout.etcDir, "hub.json"),
    frontConfig: join(layout.etcDir, "front.json"),
    database: join(layout.hubHome, "hub.sqlite"),
    recoveryLog: join(layout.hubHome, "recovery.sqlite"),
    signingKey: join(layout.hubHome, "hub-signing-key.pem"),
    frontSecret: join(layout.hubHome, "front-secret"),
    webhookSecret: join(layout.hubHome, "webhook-secret"),
    oidcClientSecret: join(layout.hubHome, "oidc-client-secret"),
    feedSocket: join(layout.runDir, "feed.sock"),
    authSocket: join(layout.runDir, "auth.sock"),
    frontSocket: join(layout.runDir, "front.sock"),
    hubUnit: join(layout.systemdDir, "jig-hub.service"),
    frontUnit: join(layout.systemdDir, "jig-front.service"),
    tmpfiles: join(layout.tmpfilesDir, "jig-hub.conf"),
    hubReadToken,
    dispatcherDir,
    dispatcherReadToken,
    publishToken,
    hostConfig,
    publisherConfig,
    agentEnv,
    codexHome,
    harnessHome: join(layout.agentsHome, ".jig"),
    harnessInstallation: join(
      layout.agentsHome,
      ".jig",
      "harness",
      "installation.json",
    ),
    clonesDir,
    hubToken: hubReadToken,
    sourceToken: hubReadToken,
    dispatcherToken: dispatcherReadToken,
    readToken: dispatcherReadToken,
    publisherToken: publishToken,
    agentsHostConfig: hostConfig,
    publishConfig: publisherConfig,
    publisherFile: publisherConfig,
    agentEnvFile: agentEnv,
    environmentFile: agentEnv,
    codexHomeDir: codexHome,
    cloneRoot: clonesDir,
    stateDir: dispatcherDir,
  };
}

/** The clone of one repository that only the agents' account works in. */
export function clonePathOf(
  layout: HubInstallLayout,
  repository: { readonly name: string },
): string {
  return join(layout.agentsHome, "clones", repository.name);
}

export const clonePathFor = clonePathOf;
export const cloneDirectoryOf = clonePathOf;
