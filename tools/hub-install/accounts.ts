// Scope: the two system accounts this installation owns. An account this
// installer did not make, or one whose home belongs to another layout, is a
// conflict rather than something to take over. Each account carries a marker
// in its home, so a rerun after a partial failure keeps only its own account.
import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { type Runner, mustRun, writeWhole } from "./commands.ts";
import {
  ACCOUNT_MARKER,
  ACCOUNT_MARKER_TEXT,
  AGENTS_USER,
  HUB_USER,
  type HubInstallLayout,
} from "./layout.ts";
import { HubInstallError } from "./staging.ts";

export interface Account {
  readonly name: string;
  readonly uid: number;
  readonly gid: number;
  readonly home: string;
}

export interface Accounts {
  readonly hub: Account;
  readonly agents: Account;
}

function readAccount(
  runner: Runner,
  name: string,
):
  | { readonly uid: number; readonly gid: number; readonly home: string }
  | undefined {
  const passwd = runner(["getent", "passwd", name], { timeoutMs: 10_000 });
  if (passwd.exitCode !== 0) return undefined;
  const line = passwd.stdout.trim().split("\n")[0] ?? "";
  const fields = line.split(":");
  if (fields.length < 7)
    throw new HubInstallError(`Cannot read the account ${name}`);
  const uid = Number(fields[2]);
  const gid = Number(fields[3]);
  const home = fields[5] ?? "";
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || !home)
    throw new HubInstallError(`Cannot read the account ${name}`);
  return { uid, gid, home };
}

function markerProblem(account: Account): string | undefined {
  const marker = join(account.home, ACCOUNT_MARKER);
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  if (stat === undefined)
    return `The account ${account.name} exists without this installer's marker`;
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== account.uid ||
    (stat.mode & 0o022) !== 0
  )
    return `The marker of ${account.name} is not a private file of that account`;
  if (readFileSync(marker, "utf8") !== ACCOUNT_MARKER_TEXT)
    return `The marker of ${account.name} belongs to another installation`;
  return undefined;
}

function ensureHome(
  account: Account,
  layoutHome: string,
  createMarker: boolean,
): void {
  const existing = lstatSync(layoutHome, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (
      !existing.isDirectory() ||
      existing.uid !== account.uid ||
      (existing.mode & 0o777) !== 0o700
    )
      throw new HubInstallError(
        `${layoutHome} must be ${account.name}'s private directory (mode 0700)`,
      );
  } else {
    mkdirSync(layoutHome, { recursive: true, mode: 0o700 });
    chownSync(layoutHome, account.uid, account.gid);
    chmodSync(layoutHome, 0o700);
  }
  const marker = join(layoutHome, ACCOUNT_MARKER);
  if (lstatSync(marker, { throwIfNoEntry: false }) === undefined) {
    if (!createMarker)
      throw new HubInstallError(
        `The account ${account.name} exists without this installer's marker`,
      );
    writeWhole(marker, ACCOUNT_MARKER_TEXT, {
      mode: 0o644,
      uid: account.uid,
      gid: account.gid,
    });
  }
  const problem = markerProblem({ ...account, home: layoutHome });
  if (problem !== undefined) throw new HubInstallError(problem);
}

function accountAt(
  runner: Runner,
  name: string,
  home: string,
  create: boolean,
): Account | undefined {
  const found = readAccount(runner, name);
  if (found !== undefined) {
    if (found.home !== home)
      throw new HubInstallError(
        `The account ${name} uses ${found.home}, not ${home}`,
      );
    return { name, ...found };
  }
  if (!create) return undefined;
  mustRun(
    runner,
    [
      "useradd",
      "--system",
      "--user-group",
      "--no-create-home",
      "--home-dir",
      home,
      "--shell",
      "/usr/sbin/nologin",
      name,
    ],
    `create the account ${name}`,
  );
  const created = readAccount(runner, name);
  if (created === undefined)
    throw new HubInstallError(`The account ${name} was not created`);
  if (created.home !== home)
    throw new HubInstallError(
      `The account ${name} uses ${created.home}, not ${home}`,
    );
  return { name, ...created };
}

export function readAccounts(
  runner: Runner,
  layout: HubInstallLayout,
): Partial<Accounts> {
  const hub = accountAt(runner, HUB_USER, layout.hubHome, false);
  const agents = accountAt(runner, AGENTS_USER, layout.agentsHome, false);
  return {
    ...(hub === undefined ? {} : { hub }),
    ...(agents === undefined ? {} : { agents }),
  };
}

/** Whether an existing install already has the accounts marked for it. */
export function accountsProblem(
  accounts: Pick<Accounts, "hub" | "agents">,
): string | undefined {
  return markerProblem(accounts.hub) ?? markerProblem(accounts.agents);
}

export function ensureAccounts(
  runner: Runner,
  layout: HubInstallLayout,
): Accounts {
  const hubExisted = readAccount(runner, HUB_USER) !== undefined;
  const agentsExisted = readAccount(runner, AGENTS_USER) !== undefined;
  const hub = accountAt(runner, HUB_USER, layout.hubHome, true);
  const agents = accountAt(runner, AGENTS_USER, layout.agentsHome, true);
  if (hub === undefined || agents === undefined)
    throw new HubInstallError("The installer could not create its accounts");
  for (const [account, home, existed] of [
    [hub, layout.hubHome, hubExisted],
    [agents, layout.agentsHome, agentsExisted],
  ] as const) {
    ensureHome(account, home, !existed);
  }
  const linger = runner(["loginctl", "enable-linger", AGENTS_USER], {
    timeoutMs: 15_000,
  });
  if (linger.exitCode !== 0)
    throw new HubInstallError(
      `Enabling lingering for ${AGENTS_USER} failed: ${linger.stderr.trim()}`,
    );
  const shown = runner(
    ["loginctl", "show-user", AGENTS_USER, "-p", "Linger", "--value"],
    { timeoutMs: 10_000 },
  );
  if (shown.exitCode === 0 && shown.stdout.trim() !== "yes")
    throw new HubInstallError(`Lingering for ${AGENTS_USER} is not enabled`);
  return { hub, agents };
}
