// Scope: the operator's repeated flow for the owner's chores on an installed
// single-machine host: enable or disable `--owner-eligible`, keep an opt-in
// across the 90-day grant renewal, and check the publisher token's rights
// before enabling. The default install stays non-owner-eligible.
import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { isRecord } from "../../lib/record.ts";
import {
  type OwnerChoreRepository,
  readOwnerChores,
} from "../../packages/dispatcher/src/host/owner-chores.ts";
import {
  readHostConfig,
  type HostConfig,
} from "../../packages/dispatcher/src/host/config.ts";
import {
  type HostScope,
  isHostScope,
} from "../../packages/protocol/src/contract/entry.ts";
import { readEnrollmentFile } from "../../packages/protocol/src/enrollment-file.ts";
import {
  type OwnerChoreName,
  ownerChoreNames,
  type OwnerChoresOptIn,
} from "../../packages/protocol/src/owner-chores.ts";
import { mustRun, runCommand, type Runner, writeWhole } from "./commands.ts";
import { type HubInstallLayout, layoutWith, pathsOf } from "./layout.ts";
import {
  type PreflightOptions,
  preflightPublisherTokens,
} from "./owner-rights.ts";
import { HubInstallError } from "./staging.ts";

export interface OwnerChoresState {
  readonly version: 1;
  readonly hostId?: string;
  readonly ownerEligible: boolean;
  /** The Hub was asked for this and has not been seen to agree. */
  readonly pending?: true;
  readonly repositories: Readonly<Record<string, OwnerChoresOptIn>>;
  readonly updatedAtMs: number;
}

export interface InstalledHostView {
  readonly hostId: string;
  readonly label?: string;
  readonly role?: string;
  readonly status?: string;
  readonly ownerEligible?: boolean;
  readonly scope?: HostScope;
  readonly grantRevision?: number;
  readonly grantExpiresAtMs?: number;
}

export interface OwnerChoresAdmin {
  hosts(): Promise<readonly InstalledHostView[]> | readonly InstalledHostView[];
  grant(
    hostId: string,
    scope: HostScope,
    ownerEligible: boolean,
  ):
    | Promise<InstalledHostView | Record<string, unknown>>
    | InstalledHostView
    | Record<string, unknown>;
}

export interface OwnerChoresOptions {
  readonly layout?: Partial<HubInstallLayout>;
  readonly hostConfig: string;
  readonly publisherFile?: string;
  readonly hostId?: string;
  readonly installed?: string;
  readonly hubConfig?: string;
  readonly admin?: OwnerChoresAdmin;
  readonly runner?: Runner;
  readonly forgeApi?: string;
  readonly readOAuthScopes?: PreflightOptions["readOAuthScopes"];
  readonly now?: () => number;
}

export const ownerChoresStateFile = (layout: HubInstallLayout): string =>
  join(layout.etcDir, "owner-chores.json");

const NO_STATE = (nowMs: number): OwnerChoresState => ({
  version: 1,
  ownerEligible: false,
  repositories: {},
  updatedAtMs: nowMs,
});

function readStateFile(path: string, nowMs: number): OwnerChoresState {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return NO_STATE(nowMs);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0)
    throw new HubInstallError(`${path} is not a protected state file`);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new HubInstallError(`${path} is not valid JSON`);
  }
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    typeof value.ownerEligible !== "boolean" ||
    (value.hostId !== undefined && typeof value.hostId !== "string") ||
    !isRecord(value.repositories)
  )
    throw new HubInstallError(`${path} is not an owner-chores state file`);
  return {
    version: 1,
    ...(typeof value.hostId === "string" ? { hostId: value.hostId } : {}),
    ownerEligible: value.ownerEligible,
    ...(value.pending === true ? { pending: true } : {}),
    repositories: value.repositories as Record<string, OwnerChoresOptIn>,
    updatedAtMs:
      typeof value.updatedAtMs === "number" &&
      Number.isFinite(value.updatedAtMs)
        ? value.updatedAtMs
        : nowMs,
  };
}

const clockNow = () => Temporal.Now.instant().epochMilliseconds;

export function readOwnerChoresState(
  path: string,
  nowMs = clockNow(),
): OwnerChoresState {
  return readStateFile(path, nowMs);
}

function writeOwnerChoresState(path: string, state: OwnerChoresState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  const uid = process.getuid?.();
  writeWhole(path, `${JSON.stringify(state, null, 2)}\n`, {
    mode: 0o644,
    ...(uid === undefined ? {} : { uid, gid: process.getgid?.() ?? uid }),
  });
}

function hostViewOf(value: unknown, what: string): InstalledHostView {
  if (!isRecord(value) || typeof value.hostId !== "string")
    throw new HubInstallError(`${what} did not name the host`);
  const scope = value.scope;
  return {
    hostId: value.hostId,
    ...(typeof value.label === "string" ? { label: value.label } : {}),
    ...(typeof value.role === "string" ? { role: value.role } : {}),
    ...(typeof value.status === "string" ? { status: value.status } : {}),
    ...(typeof value.ownerEligible === "boolean"
      ? { ownerEligible: value.ownerEligible }
      : {}),
    ...(isHostScope(scope) ? { scope } : {}),
    ...(typeof value.grantRevision === "number"
      ? { grantRevision: value.grantRevision }
      : {}),
    ...(typeof value.grantExpiresAtMs === "number"
      ? { grantExpiresAtMs: value.grantExpiresAtMs }
      : {}),
  };
}

async function hostList(admin: OwnerChoresAdmin): Promise<InstalledHostView[]> {
  const listed = await admin.hosts();
  if (!Array.isArray(listed))
    throw new HubInstallError("The Hub host list is not a list");
  return listed.map((entry, index) =>
    hostViewOf(entry, `Host ${index + 1} of the Hub`),
  );
}

function localHostId(host: HostConfig): string | undefined {
  try {
    return readEnrollmentFile(
      join(host.state, `${host.instance}.json`),
      host.instance,
    )?.hostId;
  } catch (error) {
    swallow(error, "the local enrollment file could not be read");
    return undefined;
  }
}

function chosenHost(
  hosts: readonly InstalledHostView[],
  wanted: string | undefined,
): InstalledHostView {
  if (wanted !== undefined) {
    const found = hosts.find((host) => host.hostId === wanted);
    if (!found)
      throw new HubInstallError(`The Hub has no enrolled host ${wanted}`);
    return found;
  }
  const active = hosts.filter((host) => host.status === "active");
  if (active.length === 1) return active[0] as InstalledHostView;
  if (hosts.length === 1) return hosts[0] as InstalledHostView;
  throw new HubInstallError(
    "Name the installed host with --host; the Hub has several or none that wait",
  );
}

function scopeOf(host: InstalledHostView, hostId: string): HostScope {
  if (host.scope === undefined)
    throw new HubInstallError(`The Hub gave no scope for host ${hostId}`);
  return host.scope;
}

/** The account that owns `path`, when this process is root and must act as it:
 * the Hub refuses secrets of another account, and git another's clone. */
function ownerAccount(path: string): { uid?: number; gid?: number } {
  if (process.getuid?.() !== 0) return {};
  const { uid, gid } = statSync(path);
  return { uid, gid };
}

const gitHome = (layout: HubInstallLayout) =>
  process.getuid?.() === 0 ? layout.agentsHome : process.env.HOME;

/** What each repository of the host opts into on its default branch. One that
 * cannot be read stops the command, so that none is left unchecked. */
async function ownerChoreRepositories(
  host: HostConfig,
  options: OwnerChoresOptions,
): Promise<readonly OwnerChoreRepository[]> {
  const runner = options.runner ?? runCommand;
  const home = gitHome(layoutWith(options.layout));
  const found: OwnerChoreRepository[] = [];
  for (const [repo, clone] of Object.entries(host.repositories).sort(
    ([left], [right]) => (left < right ? -1 : 1),
  )) {
    const opted = await readOwnerChores(
      repo,
      (args) =>
        mustRun(
          runner,
          [host.git, "-C", clone, "-c", "core.hooksPath=/dev/null", ...args],
          `Reading the default branch of ${repo}`,
          {
            ...ownerAccount(clone),
            env: {
              PATH: process.env.PATH ?? "/usr/bin:/bin",
              GIT_TERMINAL_PROMPT: "0",
              ...(home === undefined ? {} : { HOME: home }),
            },
          },
        ).stdout,
    );
    if (opted) found.push(opted);
  }
  return found;
}

function adminFor(options: OwnerChoresOptions): OwnerChoresAdmin {
  if (options.admin) return options.admin;
  const layout = layoutWith(options.layout);
  const installed = options.installed;
  const hubConfig = options.hubConfig ?? pathsOf(layout).hubConfig;
  if (!installed)
    throw new HubInstallError(
      "Name the installed programs with --installed <dir>",
    );
  const runner = options.runner ?? runCommand;
  const run = (args: readonly string[]): unknown => {
    const ran = mustRun(
      runner,
      [
        process.execPath,
        "--no-env-file",
        "--no-install",
        join(installed, "hub/main.js"),
        ...args,
      ],
      "The Hub command",
      {
        ...ownerAccount(layout.hubHome),
        cwd: join(installed, "hub"),
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: layout.hubHome,
          XDG_RUNTIME_DIR: layout.runDir,
        },
      },
    );
    try {
      return JSON.parse(ran.stdout.trim());
    } catch {
      throw new HubInstallError("The Hub command did not print JSON");
    }
  };
  return {
    hosts: () => run(["hosts", hubConfig]) as readonly InstalledHostView[],
    grant: (hostId, scope, ownerEligible) => {
      const dir = mkdtempSync(join(tmpdir(), "jig-owner-chores-"));
      chmodSync(dir, 0o700);
      try {
        const scopeFile = join(dir, "scope.json");
        writeFileSync(scopeFile, JSON.stringify(scope), { mode: 0o600 });
        chmodSync(scopeFile, 0o600);
        const { uid, gid } = ownerAccount(layout.hubHome);
        if (uid !== undefined && gid !== undefined)
          for (const path of [scopeFile, dir]) chownSync(path, uid, gid);
        return run([
          "grant",
          hubConfig,
          hostId,
          "--scope",
          scopeFile,
          ...(ownerEligible ? ["--owner-eligible"] : []),
        ]) as Record<string, unknown>;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

interface Current {
  readonly host: HostConfig;
  readonly admin: OwnerChoresAdmin;
  readonly view: InstalledHostView;
  readonly scope: HostScope;
  readonly statePath: string;
  readonly state: OwnerChoresState;
  readonly nowMs: number;
}

async function current(options: OwnerChoresOptions): Promise<Current> {
  const host = readHostConfig(options.hostConfig);
  const admin = adminFor(options);
  const hosts = await hostList(admin);
  const wanted = options.hostId ?? localHostId(host);
  const view = chosenHost(hosts, wanted);
  const scope = scopeOf(view, view.hostId);
  const layout = layoutWith(options.layout);
  const statePath = ownerChoresStateFile(layout);
  const nowMs = (options.now ?? clockNow)();
  const state = readStateFile(statePath, nowMs);
  return {
    host,
    admin,
    view,
    scope,
    statePath,
    state,
    nowMs,
  };
}

export interface OwnerChoresResult {
  readonly hostId: string;
  readonly ownerEligible: boolean;
  readonly grantRevision?: number;
  readonly grantExpiresAtMs?: number;
  readonly repositories: readonly {
    readonly repo: string;
    readonly chores: readonly OwnerChoreName[];
  }[];
  readonly checkedTokens: readonly string[];
  readonly statePath: string;
}

function result(
  view: InstalledHostView,
  ownerEligible: boolean,
  repositories: readonly OwnerChoreRepository[],
  checkedTokens: readonly string[],
  statePath: string,
): OwnerChoresResult {
  const granted = hostViewOf(view, "The Hub grant answer");
  return {
    hostId: granted.hostId,
    ownerEligible: granted.ownerEligible ?? ownerEligible,
    ...(granted.grantRevision === undefined
      ? {}
      : { grantRevision: granted.grantRevision }),
    ...(granted.grantExpiresAtMs === undefined
      ? {}
      : { grantExpiresAtMs: granted.grantExpiresAtMs }),
    repositories: repositories.map(({ repo, chores }) => ({ repo, chores })),
    checkedTokens,
    statePath,
  };
}

/** Change the grant between two records: the first says what was asked for, so
 * that a command cut short in between is completed by the next one. */
async function setEligible(
  at: Current,
  enable: boolean,
  repositories: OwnerChoresState["repositories"],
): Promise<InstalledHostView> {
  const { hostId } = at.view;
  const state: OwnerChoresState = {
    version: 1,
    hostId,
    ownerEligible: enable,
    repositories,
    updatedAtMs: at.nowMs,
  };
  writeOwnerChoresState(at.statePath, { ...state, pending: true });
  const granted = await at.admin.grant(hostId, at.scope, enable);
  const view = hostViewOf(granted, "The Hub grant answer");
  writeOwnerChoresState(at.statePath, state);
  return view;
}

async function enableAt(
  at: Current,
  options: OwnerChoresOptions,
): Promise<OwnerChoresResult> {
  if (at.view.role === "integration")
    throw new HubInstallError(
      "An integration host reports about sources and cannot hold an owner lease",
    );
  const repositories = await ownerChoreRepositories(at.host, options);
  const checkedTokens = await preflightPublisherTokens({
    publisherFile: options.publisherFile ?? at.host.publisherFile,
    repositories,
    scope: at.scope,
    nowMs: at.nowMs,
    forgeApi: options.forgeApi,
    readOAuthScopes: options.readOAuthScopes,
  });
  const view = await setEligible(
    at,
    true,
    Object.fromEntries(repositories.map(({ repo, optIn }) => [repo, optIn])),
  );
  return result(view, true, repositories, checkedTokens, at.statePath);
}

/** Enable `--owner-eligible` after checking required token rights, and record
 * the opt-in so a later renewal keeps it. */
export async function enableOwnerChores(
  options: OwnerChoresOptions,
): Promise<OwnerChoresResult> {
  return await enableAt(await current(options), options);
}

/** Disable `--owner-eligible` and record that the host opted out. It reads no
 * repository, so nothing that fails there keeps the chores on. */
export async function disableOwnerChores(
  options: OwnerChoresOptions,
): Promise<OwnerChoresResult> {
  const at = await current(options);
  const view = await setEligible(at, false, {});
  return result(view, false, [], [], at.statePath);
}

/** Whether a renewal may go by the record: it is this host's, or there is none
 * and the Hub has the chores off as well. */
function checkRecord({ state, view }: Current): void {
  const isRecorded = state.hostId !== undefined;
  if (isRecorded && state.hostId !== view.hostId)
    throw new HubInstallError(
      `The recorded choice is for host ${state.hostId}, not ${view.hostId}. Run enable or disable for ${view.hostId}`,
    );
  if (!isRecorded && view.ownerEligible === true)
    throw new HubInstallError(
      `The Hub has the owner's chores on for ${view.hostId}, and this machine has no record of it. Run enable or disable`,
    );
}

/** Re-grant the installed host during the 90-day renewal, keeping
 * `--owner-eligible` when the host opted in. An enable that was cut short is
 * completed, with its checks. */
export async function renewOwnerChores(
  options: OwnerChoresOptions,
): Promise<OwnerChoresResult> {
  const at = await current(options);
  checkRecord(at);
  const { ownerEligible, pending, repositories } = at.state;
  if (ownerEligible && pending) return await enableAt(at, options);
  const view = await setEligible(at, ownerEligible, repositories);
  return result(
    view,
    ownerEligible,
    Object.entries(repositories).map(([repo, optIn]) => ({
      repo,
      optIn,
      chores: ownerChoreNames(optIn),
    })),
    [],
    at.statePath,
  );
}

/** Show the host's grant at the Hub beside the opt-in recorded on this machine. */
export async function ownerChoresStatus(options: OwnerChoresOptions): Promise<{
  readonly hostId: string;
  readonly ownerEligible: boolean;
  readonly recordedOwnerEligible: boolean;
  /** A change was cut short; `renew` completes it. */
  readonly pending: boolean;
  readonly grantRevision?: number;
  readonly grantExpiresAtMs?: number;
  readonly repositories: readonly {
    readonly repo: string;
    readonly chores: readonly OwnerChoreName[];
  }[];
  readonly statePath: string;
}> {
  const at = await current(options);
  const repositories = await ownerChoreRepositories(at.host, options);
  return {
    hostId: at.view.hostId,
    ownerEligible: at.view.ownerEligible === true,
    recordedOwnerEligible: at.state.ownerEligible,
    pending: at.state.pending === true,
    ...(at.view.grantRevision === undefined
      ? {}
      : { grantRevision: at.view.grantRevision }),
    ...(at.view.grantExpiresAtMs === undefined
      ? {}
      : { grantExpiresAtMs: at.view.grantExpiresAtMs }),
    repositories: repositories.map(({ repo, chores }) => ({ repo, chores })),
    statePath: at.statePath,
  };
}

const USAGE =
  "usage: bun --no-env-file tools/hub-install/owner-chores.ts <enable|disable|renew|status> --host-config <host.json> [--publisher <publisher.json>] [--host <host-id>] [--installed <dir>] [--hub-config <file>] [--forge-api <url>]";

const CHANGES = {
  enable: enableOwnerChores,
  disable: disableOwnerChores,
  renew: renewOwnerChores,
} as const;
type Change = keyof typeof CHANGES;
const isChange = (command: string | undefined): command is Change =>
  command !== undefined && Object.hasOwn(CHANGES, command);

const onOff = (on: boolean) => (on ? "enabled" : "off");

function sayGrant({
  grantRevision,
  grantExpiresAtMs,
  repositories,
}: Pick<
  OwnerChoresResult,
  "grantRevision" | "grantExpiresAtMs" | "repositories"
>) {
  for (const { repo, chores } of repositories)
    console.log(`  ${repo}: ${chores.join(", ")}`);
  if (grantRevision !== undefined)
    console.log(`  grant revision ${grantRevision}`);
  if (grantExpiresAtMs !== undefined)
    console.log(
      `  grant ends ${Temporal.Instant.fromEpochMilliseconds(grantExpiresAtMs).toString()}`,
    );
}

async function sayStatus(options: OwnerChoresOptions): Promise<void> {
  const status = await ownerChoresStatus(options);
  console.log(
    `Owner eligibility of ${status.hostId}: ${onOff(status.ownerEligible)} at the Hub, ${onOff(status.recordedOwnerEligible)} recorded`,
  );
  if (status.pending)
    console.log("  the last change was cut short; run renew to complete it");
  sayGrant(status);
}

async function change(command: Change, options: OwnerChoresOptions) {
  const outcome = await CHANGES[command](options);
  console.log(
    `Owner eligibility of ${outcome.hostId}: ${onOff(outcome.ownerEligible)}`,
  );
  if (outcome.checkedTokens.length > 0)
    console.log(
      `  checked token rights for ${outcome.checkedTokens.join(", ")}`,
    );
  sayGrant(outcome);
  if (outcome.ownerEligible)
    console.log(
      "  the host may hold the owner leases; the Hub offers no owner duty yet",
    );
}

async function main(): Promise<number> {
  const { values, positionals } = strictOptions(
    {
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        "host-config": { type: "string" },
        publisher: { type: "string" },
        host: { type: "string" },
        installed: { type: "string" },
        "hub-config": { type: "string" },
        "forge-api": { type: "string" },
      },
    },
    USAGE,
  );
  const [command, ...extra] = positionals;
  const hostConfig = values["host-config"];
  if (extra.length > 0 || !hostConfig) throw new HubInstallError(USAGE);
  const named = {
    publisherFile: values.publisher,
    hostId: values.host,
    installed: values.installed,
    hubConfig: values["hub-config"],
    forgeApi: values["forge-api"],
  };
  const options: OwnerChoresOptions = {
    hostConfig,
    ...Object.fromEntries(Object.entries(named).filter(([, value]) => value)),
  };
  if (command === "status") await sayStatus(options);
  else if (isChange(command)) await change(command, options);
  else throw new HubInstallError(USAGE);
  return 0;
}

if (import.meta.main) cli(main);
