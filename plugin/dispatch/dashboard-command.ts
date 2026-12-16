/**
 * `jig dispatch dashboard`'s command line: the foreground reader, its
 * installed retry timer (`--install`, `--uninstall`, `--status`,
 * `--scheduled`), the access record (`--access`), and `--snapshot <file>`,
 * which writes the page's snapshot of the state database for a dashboard
 * that cannot reach the host's own (`lib/dashboard-snapshot.ts`).
 */
import { ExitError } from "../shared/cli.ts";
import { USAGE_EXIT } from "../shared/command-line.ts";
import type { DashboardArgs } from "./command.ts";
import { dashboardMain } from "./dashboard.ts";
import { dashboardAccess } from "./dashboard-access.ts";
import {
  dashboardInstall,
  dashboardStatus,
  scheduledDashboard,
} from "./dashboard-install.ts";
import { actSettings } from "./lib/dashboard-acts.ts";
import { writeDashboardSnapshot } from "./lib/dashboard-snapshot.ts";
import { type MachineConfig, machineConfigPath } from "./lib/machine-config.ts";
import { stateRoot } from "./receipts.ts";

/** `jig dispatch dashboard`: the machine file's address and whether it asks for the token. */
function dashboardCommand(
  port: number | undefined,
  machine: MachineConfig | null,
): Promise<number> {
  return dashboardMain(
    machine?.dashboardListen ?? null,
    port,
    machineConfigPath(),
    machine?.dashboardRequireToken ?? true,
    machine?.dashboardAllowedHosts ?? [],
    machine?.dashboardSocket ?? null,
    actSettings(machine),
    machine?.dashboardHub ?? null,
    machine?.dashboardViewerGrants ?? null,
  );
}

/** `jig dispatch dashboard --snapshot <file>`: write the page's snapshot of this host's state database. */
function snapshotCommand(target: string): number {
  const written = writeDashboardSnapshot(stateRoot(), target);
  if (!written.ok) {
    console.error(`jig dispatch dashboard: ${written.failure.reason}`);
    return 1;
  }
  const rows = Object.entries(written.value.rows)
    .map(([table, n]) => `${table} ${n}`)
    .join(", ");
  console.log(
    `jig dispatch dashboard: snapshot written to ${target} (${written.value.bytes} bytes; rows: ${rows})`,
  );
  return 0;
}

function checkDashboardArguments(args: DashboardArgs): void {
  const actions = [
    args.install,
    args.uninstall,
    args.status,
    args.access,
    args.scheduled,
    args.snapshot !== undefined,
  ].filter(Boolean).length;
  if (
    actions > 1 ||
    (actions > 0 && args.port !== undefined) ||
    (args.confirm && !args.install && !args.uninstall)
  )
    throw new ExitError(
      USAGE_EXIT,
      "Choose one dashboard action; --port is for the foreground reader and --yes for install/uninstall",
    );
}

/** Route the dashboard lifecycle separately from dispatch's other actions; `machineFile` reads the machine file only for the foreground reader. */
export function dashboardAction(
  args: DashboardArgs,
  script: string,
  machineFile: () => MachineConfig | null,
): number | Promise<number> {
  checkDashboardArguments(args);
  if (args.install || args.uninstall)
    return dashboardInstall(args.confirm, args.uninstall, script);
  if (args.status) return dashboardStatus();
  if (args.access) return dashboardAccess();
  if (args.scheduled) return scheduledDashboard(script);
  if (args.snapshot !== undefined) return snapshotCommand(args.snapshot);
  return dashboardCommand(args.port, machineFile());
}
