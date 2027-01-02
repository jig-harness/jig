// Scope: the privileged half of the single-machine install. It creates the
// two accounts and their private files, writes the hub and front settings,
// installs the units and private Serve route, provisions the database, then
// starts the hub before the front. A rerun keeps every marked artifact of
// the same installation and repairs only what is missing.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { ensureAccounts, type Accounts } from "./accounts.ts";
import {
  type Runner,
  removeStagingFilesIn,
  runCommand,
  writeWhole,
} from "./commands.ts";
import { readCompanySignIn, settleSettings } from "./company-sign-in.ts";
import {
  choosePorts,
  existingPorts,
  installDigests,
  readJson,
  type ListenerPorts,
} from "./config.ts";
import { ensurePrivateDirectories, ensureSecrets } from "./files.ts";
import {
  INSTALL_MARKER_TEXT,
  type HubInstallLayout,
  type HubInstallPaths,
  layoutWith,
  pathsOf,
} from "./layout.ts";
import { BUBBLEWRAP, bubblewrapProblem } from "./machine-tools.ts";
import { readTailscale } from "./machine.ts";
import {
  configureServe,
  reloadAndEnable,
  restartUnit,
  startUnit,
  writeUnits,
} from "./services.ts";
import { HubInstallError, lockedFile } from "./staging.ts";

export interface SetupOptions {
  /** `/opt/jig/<commit>` from the installed program copy. */
  readonly installed: string;
  readonly layout?: Partial<HubInstallLayout>;
  readonly runner?: Runner;
  readonly waitMs?: number;
  readonly bun?: string;
  readonly dashboardLogin?: string;
  /** The file with the company's sign-in settings, to turn it on. */
  readonly oidcFile?: string;
}

export interface SetupResult {
  readonly installed: string;
  readonly layout: HubInstallLayout;
  readonly paths: HubInstallPaths;
  readonly accounts: Accounts;
  readonly dashboardOrigin: string;
  readonly ports: ListenerPorts;
}

const DEFAULT_WAIT_MS = 30_000;

function writeInstallMarker(layout: HubInstallLayout, installed: string): void {
  const stat = lstatSync(layout.marker, { throwIfNoEntry: false });
  if (stat !== undefined) {
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.uid !== 0 ||
      (stat.mode & 0o777) !== 0o644
    )
      throw new HubInstallError(
        `${layout.marker} is not a root-owned install marker`,
      );
    const text = readFileSync(layout.marker, "utf8");
    if (!text.startsWith(INSTALL_MARKER_TEXT))
      throw new HubInstallError(
        `${layout.marker} belongs to another installation`,
      );
    const recorded = text.slice(INSTALL_MARKER_TEXT.length).trim();
    if (recorded !== "" && recorded !== installed)
      throw new HubInstallError(
        `${layout.marker} names another installed copy: ${recorded}`,
      );
    if (recorded === installed) return;
  }
  writeWhole(layout.marker, `${INSTALL_MARKER_TEXT}${installed}\n`, {
    mode: 0o644,
    uid: 0,
    gid: 0,
  });
}

function provision(
  runner: Runner,
  bun: string,
  installed: string,
  paths: HubInstallPaths,
  accounts: Accounts,
  layout: HubInstallLayout,
): void {
  const ran = runner(
    [
      bun,
      "--no-env-file",
      "--no-install",
      `${installed}/hub/main.js`,
      "provision",
      paths.hubConfig,
    ],
    {
      cwd: `${installed}/hub`,
      uid: accounts.hub.uid,
      gid: accounts.hub.gid,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: layout.hubHome,
        XDG_RUNTIME_DIR: layout.runDir,
      },
      timeoutMs: 120_000,
    },
  );
  if (ran.exitCode !== 0)
    throw new HubInstallError(
      `Provisioning the hub failed${ran.exitCode === null ? "" : ` (exit ${ran.exitCode})`}${
        ran.stderr.trim() ? `: ${ran.stderr.trim()}` : ""
      }`,
    );
}

export async function waitForHubReady(
  feedSocket: string,
  waitMs = DEFAULT_WAIT_MS,
): Promise<void> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    try {
      const answer = await fetch("http://localhost/ready", {
        unix: feedSocket,
        signal: AbortSignal.timeout(5_000),
      });
      if (answer.status === 200) {
        await answer.body?.cancel();
        return;
      }
      await answer.body?.cancel();
    } catch {
      // The socket or the hub is not ready yet.
    }
    if (performance.now() >= deadline)
      throw new HubInstallError(
        `The hub did not become ready within ${Math.round(waitMs / 1000)} seconds`,
      );
    await Bun.sleep(100);
  }
}

export async function waitForFront(
  frontSocket: string,
  dashboardOrigin: string,
  login: string,
  waitMs = DEFAULT_WAIT_MS,
): Promise<void> {
  const deadline = performance.now() + waitMs;
  const opened = new URL(dashboardOrigin).host;
  for (;;) {
    try {
      const answer = await fetch("http://localhost/", {
        unix: frontSocket,
        headers: {
          "X-Forwarded-Host": opened,
          "Tailscale-User-Login": login,
          // The front refuses this machine itself, so ask as another device:
          // an address that is kept for examples.
          "X-Forwarded-For": "192.0.2.1",
        },
        signal: AbortSignal.timeout(5_000),
      });
      await answer.body?.cancel();
      if (answer.status === 200) return;
    } catch {
      // The front socket or the hub behind it is not ready yet.
    }
    if (performance.now() >= deadline)
      throw new HubInstallError(
        `The dashboard front did not answer within ${Math.round(waitMs / 1000)} seconds`,
      );
    await Bun.sleep(100);
  }
}

function removeStaging(layout: HubInstallLayout): void {
  removeStagingFilesIn([
    layout.etcDir,
    layout.hubHome,
    layout.runDir,
    layout.systemdDir,
    layout.tmpfilesDir,
    layout.installRoot,
  ]);
}

/** The service accounts, once the agents' own can start the isolation. The
 * checks before a first install could only try it as another person. Lingering
 * returns before the account's user manager runs, and the manager's processes
 * count towards the account's limits: so it is started, and waited for, first. */
export function prepareAccounts(
  runner: Runner,
  layout: HubInstallLayout,
): Accounts {
  const accounts = ensureAccounts(runner, layout);
  const manager = `user@${accounts.agents.uid}.service`;
  const started = runner(["systemctl", "start", manager], {
    timeoutMs: 120_000,
  });
  const problem =
    started.exitCode === 0
      ? bubblewrapProblem(runner, BUBBLEWRAP, 0, accounts.agents)
      : `The user manager of ${accounts.agents.name} did not start (${started.stderr.trim() || "no answer from systemctl"}). The agents' services need it. Look at journalctl -u ${manager} and correct what it names, for example a process limit set for the account.`;
  if (problem !== undefined)
    throw new HubInstallError(
      `${problem} This run started no Jig service. Run the installer again afterwards.`,
    );
  return accounts;
}

export async function setupHub(options: SetupOptions): Promise<SetupResult> {
  if (process.getuid?.() !== 0)
    throw new HubInstallError(
      "The hub installer setup step must run as root through sudo",
    );
  const layout = layoutWith(options.layout);
  const paths = pathsOf(layout);
  const runner = options.runner ?? runCommand;
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const installed = options.installed;
  if (!/^[0-9a-f]{40}$/.test(basename(installed)))
    throw new HubInstallError("Expected an installed copy named by its commit");
  if (!existsSync(`${installed}/hub/main.js`))
    throw new HubInstallError(`No installed hub program at ${installed}/hub`);

  return await lockedFile(layout.lockFile, async () => {
    const accounts = prepareAccounts(runner, layout);
    ensurePrivateDirectories(layout, paths, accounts.hub);
    removeStaging(layout);
    ensureSecrets(paths, accounts.hub);

    const bun = options.bun ?? process.execPath;
    const tailscale = readTailscale(runner);
    const dashboardOrigin = tailscale.dashboardOrigin;
    const digests = installDigests(installed);

    const existingHub = readJson(paths.hubConfig);
    let ports: ListenerPorts;
    if (existingHub === undefined) {
      ports = await choosePorts();
    } else {
      ports = existingPorts(existingHub) ?? (await choosePorts());
    }
    const settingsChanged = settleSettings({
      paths,
      installed,
      digests,
      ports,
      dashboardOrigin,
      signIn: options.oidcFile
        ? readCompanySignIn(options.oidcFile, paths, dashboardOrigin)
        : undefined,
      hub: accounts.hub,
      uid: 0,
    });

    writeInstallMarker(layout, installed);
    writeUnits({ bun, installed, layout, paths });
    reloadAndEnable(runner);
    configureServe(runner, paths);
    provision(runner, bun, installed, paths, accounts, layout);
    const start = settingsChanged ? restartUnit : startUnit;
    start(runner, "jig-hub.service");
    await waitForHubReady(paths.feedSocket, waitMs);
    start(runner, "jig-front.service");
    await waitForFront(
      paths.frontSocket,
      dashboardOrigin,
      options.dashboardLogin ?? tailscale.login ?? "installer",
      waitMs,
    );
    return { installed, layout, paths, accounts, dashboardOrigin, ports };
  });
}

// Re-export the configuration digest helper for callers that inspect builds.
export { installDigests } from "./config.ts";
export { setupHub as installHub };
