// Scope: the two system accounts this installation owns. An account this
// installer did not make, or one whose home belongs to another layout, is a
// conflict rather than something to take over. Ownership is recorded durably
// in a root-owned marker inside `etcDir` before each `useradd` so unprivileged
// preflight can verify reruns without entering `0700` homes and an interrupted
// run reconciles cleanly on rerun.
import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { type Runner, mustRun, writeWhole } from "./commands.ts";
import {
  ACCOUNT_MARKER_TEXT,
  AGENTS_USER,
  HUB_USER,
  type HubInstallLayout,
  accountMarkerPath,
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

function expectedMarkerText(name: string, home: string): string {
  return `${ACCOUNT_MARKER_TEXT}${name}\n${home}\n`;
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

function etcDirProblem(
  etcDir: string,
  expectedOwner: number,
): string | undefined {
  const stat = lstatSync(etcDir, { throwIfNoEntry: false });
  if (stat === undefined) return `${etcDir} does not exist`;
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== expectedOwner ||
    (stat.mode & 0o022) !== 0
  )
    return `${etcDir} is not a protected directory owned by user ${expectedOwner}`;
  return undefined;
}

function markerProblem(
  layout: HubInstallLayout,
  name: string,
  home: string,
  expectedOwner: number,
): string | undefined {
  const dirIssue = etcDirProblem(layout.etcDir, expectedOwner);
  if (dirIssue !== undefined) return dirIssue;
  const marker = accountMarkerPath(layout, name);
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  if (stat === undefined)
    return `The account ${name} exists without this installer's marker`;
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    stat.uid !== expectedOwner ||
    (stat.mode & 0o022) !== 0
  )
    return `The marker of ${name} is not a protected file owned by user ${expectedOwner}`;
  if (readFileSync(marker, "utf8") !== expectedMarkerText(name, home))
    return `The marker of ${name} belongs to another installation`;
  return undefined;
}

function ensureEtcDir(etcDir: string, owner: number): void {
  const existing = lstatSync(etcDir, { throwIfNoEntry: false });
  if (existing === undefined) {
    mkdirSync(etcDir, { recursive: true, mode: 0o755 });
    const gid = owner === 0 ? 0 : (process.getgid?.() ?? 0);
    if (owner !== process.getuid?.() || gid !== process.getgid?.())
      chownSync(etcDir, owner, gid);
    chmodSync(etcDir, 0o755);
  }
  const problem = etcDirProblem(etcDir, owner);
  if (problem !== undefined) throw new HubInstallError(problem);
}

function ensureHome(account: Account, layoutHome: string): void {
  const existing = lstatSync(layoutHome, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (
      !existing.isDirectory() ||
      existing.isSymbolicLink() ||
      existing.uid !== account.uid ||
      (existing.mode & 0o777) !== 0o700
    )
      throw new HubInstallError(
        `${layoutHome} must be ${account.name}'s private directory (mode 0700)`,
      );
    return;
  }
  mkdirSync(layoutHome, { recursive: true, mode: 0o700 });
  chownSync(layoutHome, account.uid, account.gid);
  chmodSync(layoutHome, 0o700);
}

export function accountAt(
  runner: Runner,
  name: string,
  home: string,
): Account | undefined {
  const found = readAccount(runner, name);
  if (found === undefined) return undefined;
  if (found.home !== home)
    throw new HubInstallError(
      `The account ${name} uses ${found.home}, not ${home}`,
    );
  return { name, ...found };
}

function ensureOneAccount(
  runner: Runner,
  layout: HubInstallLayout,
  name: string,
  home: string,
  markerOwner: number,
): Account {
  const existing = accountAt(runner, name, home);
  if (existing !== undefined) {
    const problem = markerProblem(layout, name, home, markerOwner);
    if (problem !== undefined) throw new HubInstallError(problem);
    ensureHome(existing, home);
    return existing;
  }
  const marker = accountMarkerPath(layout, name);
  if (lstatSync(marker, { throwIfNoEntry: false }) !== undefined) {
    const problem = markerProblem(layout, name, home, markerOwner);
    if (problem !== undefined) throw new HubInstallError(problem);
  }
  writeWhole(marker, expectedMarkerText(name, home), {
    mode: 0o644,
    uid: markerOwner,
    gid: markerOwner === 0 ? 0 : (process.getgid?.() ?? 0),
  });
  try {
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
  } catch (error) {
    if (readAccount(runner, name) === undefined)
      rmSync(marker, { force: true });
    throw error;
  }
  const created = accountAt(runner, name, home);
  if (created === undefined)
    throw new HubInstallError(`The account ${name} was not created`);
  ensureHome(created, home);
  return created;
}

export function readAccounts(
  runner: Runner,
  layout: HubInstallLayout,
): Partial<Accounts> {
  const hub = accountAt(runner, HUB_USER, layout.hubHome);
  const agents = accountAt(runner, AGENTS_USER, layout.agentsHome);
  return {
    ...(hub === undefined ? {} : { hub }),
    ...(agents === undefined ? {} : { agents }),
  };
}

/** Whether every existing installer account carries its root-owned ownership
 * marker in `etcDir` (allowing either a complete install or a resumable partial
 * install while refusing any foreign account). */
export function accountsProblem(
  layout: HubInstallLayout,
  accounts: Partial<Accounts>,
  markerOwner = 0,
): string | undefined {
  for (const [account, expectedHome] of [
    [accounts.hub, layout.hubHome],
    [accounts.agents, layout.agentsHome],
  ] as const) {
    if (account === undefined) continue;
    const problem = markerProblem(
      layout,
      account.name,
      expectedHome,
      markerOwner,
    );
    if (problem !== undefined) return problem;
  }
  return undefined;
}

export function ensureAccounts(
  runner: Runner,
  layout: HubInstallLayout,
  options?: { readonly markerOwner?: number },
): Accounts {
  const markerOwner = options?.markerOwner ?? process.getuid?.() ?? 0;
  ensureEtcDir(layout.etcDir, markerOwner);
  const hub = ensureOneAccount(
    runner,
    layout,
    HUB_USER,
    layout.hubHome,
    markerOwner,
  );
  const agents = ensureOneAccount(
    runner,
    layout,
    AGENTS_USER,
    layout.agentsHome,
    markerOwner,
  );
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
