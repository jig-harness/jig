/**
 * `jig dispatch dashboard`'s command line: the foreground reader, its
 * installed retry timer (`--install`, `--uninstall`, `--status`,
 * `--scheduled`), the access record (`--access`), and `--snapshot <file>`,
 * which writes the page's snapshot of the state database for a dashboard
 * that cannot reach the host's own (`lib/dashboard-snapshot.ts`).
 */
import { ExitError } from "../shared/cli.ts";
import { pathValue, USAGE_EXIT } from "../shared/command-line.ts";
import {
  command,
  constant,
  type InferValue,
  message,
  object,
  option,
  optional,
  type ValueParser,
} from "../shared/vendor/optique.mjs";
import { DEFAULT_PORT, dashboardMain } from "./dashboard.ts";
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

/** A port between 1 and 65535. */
const portValue: ValueParser<"sync", number> = {
  mode: "sync",
  metavar: "PORT",
  placeholder: 1,
  parse: (input) =>
    /^[1-9][0-9]*$/.test(input) && Number(input) <= 65_535
      ? { success: true, value: Number(input) }
      : {
          success: false,
          error: message`Expected a port between 1 and 65535, but got ${input}.`,
        },
  format: (value) => String(value),
};

export const dashboard = command(
  "dashboard",
  object({
    action: constant("dashboard"),
    install: option("--install"),
    uninstall: option("--uninstall"),
    confirm: option("--yes"),
    status: option("--status"),
    access: option("--access"),
    scheduled: option("--scheduled"),
    port: optional(
      option("--port", portValue, {
        description: message`The port to listen on. Without it, the port dashboard.listen names, else ${String(DEFAULT_PORT)}.`,
      }),
    ),
    snapshot: optional(
      option("--snapshot", pathValue, {
        description: message`Write the page's snapshot of the state database to this file and exit: the whole schema, and the rows of the tables the page and its opener read, for a dashboard that reads it in place.`,
      }),
    ),
  }),
  {
    brief: message`Serve one page over the outcome log, filtered by time, repository, stage, account and class.`,
    description: message`Listens on the machine file's dashboard.listen, an address in the private or loopback ranges, until stopped; prints its URL with the token a request needs. It reads the log when the page asks and writes nothing. --access prints the installed reader's URL, or the token-free address of a front named as dashboard.front with its QR code. --snapshot writes the page's snapshot of the state database for a dashboard that cannot reach it.`,
  },
);

type DashboardArgs = InferValue<typeof dashboard>;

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
