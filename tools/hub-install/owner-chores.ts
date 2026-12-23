// Scope: the operator's repeated flow for the owner's chores on an installed
// single-machine host: enable or disable `--owner-eligible`, keep an opt-in
// across the 90-day grant renewal, and check the publisher token's rights
// before enabling. The default install stays non-owner-eligible.
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { isRecord } from "../../lib/record.ts";
import {
  parseSettings,
  type PublisherSettings,
  SettingsProblem,
  tokenFileOf,
} from "../../packages/dispatcher/src/publisher/settings.ts";
import {
  ownerChoreRepositories,
  type OwnerChoreRepository,
} from "../../packages/dispatcher/src/host/owner-chores.ts";
import {
  readHostConfig,
  type HostConfig,
} from "../../packages/dispatcher/src/host/config.ts";
import {
  hasOwnerChores,
  ownerChoreNames,
  type OwnerChoresOptIn,
} from "@jig/protocol/owner-chores";
import { readEnrollmentFile } from "@jig/protocol/enrollment-file";
import {
  parseToken,
  parseTokenPermissions,
  permissionsFile,
  type StoredToken,
  tokenDigestOf,
} from "@jig/protocol/token-file";
import type { HostScope } from "@jig/protocol/contract";
import { isHostScope } from "@jig/protocol/contract";
import { runCommand, type Runner, writeWhole } from "./commands.ts";
import { type HubInstallLayout, layoutWith, pathsOf } from "./layout.ts";
import { HubInstallError } from "./staging.ts";

export interface OwnerChoresState {
  readonly version: 1;
  readonly hostId?: string;
  readonly ownerEligible: boolean;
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
  readonly readOAuthScopes?: (
    token: string,
    api: string,
  ) => Promise<readonly string[] | undefined> | readonly string[] | undefined;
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

export function writeOwnerChoresState(
  path: string,
  state: OwnerChoresState,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  const uid = process.getuid?.();
  writeWhole(path, `${JSON.stringify(state, null, 2)}\n`, {
    mode: 0o644,
    ...(uid === undefined ? {} : { uid, gid: process.getgid?.() ?? uid }),
  });
}

function requiredRights(
  optIn: OwnerChoresOptIn,
): Readonly<Record<string, "read" | "write">> {
  const required: Record<string, "read" | "write"> = {};
  if (optIn.labels || optIn.notices || optIn.board) {
    required.issues = "write";
    required.pull_requests = "write";
  }
  if (optIn.notices) required.contents = "write";
  if (optIn.board) required.projects = "write";
  return required;
}

export function requiredPublisherRights(
  optIn: OwnerChoresOptIn,
): Readonly<Record<string, "read" | "write">> {
  return requiredRights(optIn);
}

const LEVEL = { read: 1, write: 2, admin: 3 } as const;

/** The permissions this token's rights lack for `required`, by name. */
export function missingTokenRights(
  granted: Readonly<Record<string, string>>,
  required: Readonly<Record<string, "read" | "write">>,
): string[] {
  const missing: string[] = [];
  for (const [name, need] of Object.entries(required)) {
    const have = granted[name];
    const rank =
      have === undefined ? 0 : (LEVEL[have as keyof typeof LEVEL] ?? 0);
    if (rank < LEVEL[need]) missing.push(`${name}: ${need}`);
  }
  return missing;
}

function readPrivateFile(path: string, what: string): string {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined)
    throw new HubInstallError(`${what} ${path} is missing`);
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new HubInstallError(`${what} ${path} must be a regular file`);
  if ((stat.mode & 0o077) !== 0)
    throw new HubInstallError(
      `${what} ${path} must be readable by its owner only (mode 0600)`,
    );
  return readFileSync(path, "utf8");
}

function storedTokenOf(path: string): StoredToken {
  const stored = parseToken(readPrivateFile(path, "The publisher token file"));
  if (!stored)
    throw new HubInstallError(
      `The publisher token file ${path} does not hold one forge token`,
    );
  return stored;
}

async function classicScopes(
  token: string,
  api: string,
): Promise<readonly string[] | undefined> {
  let response: Response;
  try {
    response = await fetch(`${api}/rate_limit`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "jig-hub-install",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    swallow(error, "a classic token's scopes could not be read");
    return undefined;
  }
  const header = response.headers.get("x-oauth-scopes");
  await response.body?.cancel().catch(() => undefined);
  if (header === null) return undefined;
  return header
    .split(",")
    .map((scope) => scope.trim().toLowerCase())
    .filter((scope) => scope !== "");
}

function permissionsFromScopes(
  scopes: readonly string[],
): Readonly<Record<string, "read" | "write">> {
  const permissions: Record<string, "read" | "write"> = {};
  if (scopes.includes("repo") || scopes.includes("public_repo")) {
    permissions.issues = "write";
    permissions.pull_requests = "write";
    permissions.contents = "write";
  }
  if (scopes.includes("project")) permissions.projects = "write";
  return permissions;
}

function sidecarRights(
  tokenFile: string,
  stored: StoredToken,
  nowMs: number,
): Readonly<Record<string, string>> | undefined {
  const metaPath = permissionsFile(tokenFile);
  const stat = lstatSync(metaPath, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  const meta = parseTokenPermissions(
    readPrivateFile(metaPath, "The publisher token permissions file"),
  );
  if (!meta) return undefined;
  if (meta.tokenDigest !== tokenDigestOf(stored.token)) return undefined;
  if (meta.endsAt.epochMilliseconds <= nowMs) return undefined;
  if (stored.endsAt !== undefined && !meta.endsAt.equals(stored.endsAt))
    return undefined;
  return meta.permissions;
}

async function tokenRightsOf(
  tokenFile: string,
  stored: StoredToken,
  api: string,
  nowMs: number,
  readOAuthScopes: NonNullable<OwnerChoresOptions["readOAuthScopes"]>,
): Promise<Readonly<Record<string, string>> | undefined> {
  if (stored.endsAt !== undefined && stored.endsAt.epochMilliseconds <= nowMs)
    return undefined;
  const fromSidecar = sidecarRights(tokenFile, stored, nowMs);
  if (fromSidecar !== undefined) return fromSidecar;
  const scopes = await readOAuthScopes(stored.token, api);
  return scopes === undefined ? undefined : permissionsFromScopes(scopes);
}

export interface PreflightOptions {
  readonly publisherFile: string;
  readonly repositories: readonly OwnerChoreRepository[];
  readonly scope: HostScope;
  readonly nowMs: number;
  readonly readOAuthScopes?: OwnerChoresOptions["readOAuthScopes"];
}

/** Check each opt-in repository's publisher token has the rights its chores
 * need. Returns the repositories whose rights were checked. */
export async function preflightPublisherTokens(
  options: PreflightOptions,
): Promise<readonly string[]> {
  const checked: string[] = [];
  const optedIn = options.repositories.filter(({ optIn }) =>
    hasOwnerChores(optIn),
  );
  if (optedIn.length === 0) return checked;
  let settings: PublisherSettings;
  try {
    settings = parseSettings(
      readPrivateFile(options.publisherFile, "The publisher settings file"),
    );
  } catch (error) {
    if (error instanceof SettingsProblem)
      throw new HubInstallError(
        `The publisher settings cannot be used: ${error.message}`,
      );
    throw error;
  }
  const readOAuthScopes = options.readOAuthScopes ?? classicScopes;
  for (const { repo, optIn, chores } of optedIn) {
    if (!options.scope.repositories.includes(repo))
      throw new HubInstallError(
        `${repo} opts into ${chores.join(", ")}, but it is not in this host's scope`,
      );
    const required = requiredRights(optIn);
    let tokenFile: string;
    try {
      tokenFile = tokenFileOf(settings, repo);
    } catch (error) {
      if (error instanceof SettingsProblem)
        throw new HubInstallError(
          `The publisher settings have no token for ${repo}: ${error.message}`,
        );
      throw error;
    }
    const stored = storedTokenOf(tokenFile);
    const granted = await tokenRightsOf(
      tokenFile,
      stored,
      settings.forge.api,
      options.nowMs,
      readOAuthScopes,
    );
    if (granted === undefined)
      throw new HubInstallError(
        `The publisher token for ${repo} has no readable rights; grant ${Object.entries(
          required,
        )
          .map(([name, level]) => `${name}: ${level}`)
          .join(", ")} and keep its permissions record beside the token`,
      );
    const missing = missingTokenRights(granted, required);
    if (missing.length > 0)
      throw new HubInstallError(
        `The publisher token for ${repo} lacks the rights for ${chores.join(", ")}: ${missing.join(", ")}`,
      );
    checked.push(repo);
  }
  return checked;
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

function adminFor(options: OwnerChoresOptions): OwnerChoresAdmin {
  if (options.admin) return options.admin;
  const layout = layoutWith(options.layout);
  const installed = options.installed;
  const hubConfig = options.hubConfig ?? pathsOf(layout).hubConfig;
  if (!installed)
    throw new HubInstallError(
      "Name the installed programs with --installed, or --installed <path>",
    );
  const runner = options.runner ?? runCommand;
  const run = (args: readonly string[]): unknown => {
    const ran = runner(
      [
        process.execPath,
        "--no-env-file",
        "--no-install",
        join(installed, "hub/main.js"),
        ...args,
      ],
      {
        cwd: join(installed, "hub"),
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
        `The Hub command failed${ran.exitCode === null ? "" : ` (exit ${ran.exitCode})`}${
          ran.stderr.trim() ? `: ${ran.stderr.trim()}` : ""
        }`,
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
    readonly chores: readonly ("labels" | "notices" | "board")[];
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

async function setEligible(
  options: OwnerChoresOptions,
  enable: boolean,
  preflight: boolean,
): Promise<OwnerChoresResult> {
  const at = await current(options);
  if (enable && at.view.role === "integration")
    throw new HubInstallError(
      "An integration host reports about sources and cannot hold an owner lease",
    );
  const repositories = ownerChoreRepositories(at.host);
  const checkedTokens =
    enable && preflight
      ? await preflightPublisherTokens({
          publisherFile: options.publisherFile ?? at.host.publisherFile,
          repositories,
          scope: at.scope,
          nowMs: at.nowMs,
          ...(options.readOAuthScopes
            ? { readOAuthScopes: options.readOAuthScopes }
            : {}),
        })
      : [];
  const granted = await at.admin.grant(at.view.hostId, at.scope, enable);
  const view = hostViewOf(granted, "The Hub grant answer");
  writeOwnerChoresState(at.statePath, {
    version: 1,
    hostId: at.view.hostId,
    ownerEligible: enable,
    repositories: Object.fromEntries(
      repositories.map(({ repo, optIn }) => [repo, optIn]),
    ),
    updatedAtMs: at.nowMs,
  });
  return result(view, enable, repositories, checkedTokens, at.statePath);
}

/** Enable `--owner-eligible` after checking required token rights, and record
 * the opt-in so a later renewal keeps it. */
export function enableOwnerChores(
  options: OwnerChoresOptions,
): Promise<OwnerChoresResult> {
  return setEligible(options, true, true);
}

/** Disable `--owner-eligible` and record that the host opted out. */
export function disableOwnerChores(
  options: OwnerChoresOptions,
): Promise<OwnerChoresResult> {
  return setEligible(options, false, false);
}

/** Re-grant the installed host during the 90-day renewal, keeping
 * `--owner-eligible` when the host opted in. */
export async function renewOwnerChores(
  options: OwnerChoresOptions,
): Promise<OwnerChoresResult> {
  const at = await current(options);
  const enabled = at.state.ownerEligible;
  const repositories = ownerChoreRepositories(at.host);
  const granted = await at.admin.grant(at.view.hostId, at.scope, enabled);
  const view = hostViewOf(granted, "The Hub grant answer");
  writeOwnerChoresState(at.statePath, {
    version: 1,
    hostId: at.view.hostId,
    ownerEligible: enabled,
    repositories: Object.fromEntries(
      repositories.map(({ repo, optIn }) => [repo, optIn]),
    ),
    updatedAtMs: at.nowMs,
  });
  return result(view, enabled, repositories, [], at.statePath);
}

/** Show the host's grant at the Hub beside the opt-in recorded on this machine. */
export async function ownerChoresStatus(options: OwnerChoresOptions): Promise<{
  readonly hostId: string;
  readonly ownerEligible: boolean;
  readonly recordedOwnerEligible: boolean;
  readonly grantRevision?: number;
  readonly grantExpiresAtMs?: number;
  readonly repositories: readonly {
    readonly repo: string;
    readonly chores: readonly ("labels" | "notices" | "board")[];
  }[];
  readonly statePath: string;
}> {
  const at = await current(options);
  const repositories = ownerChoreRepositories(at.host);
  return {
    hostId: at.view.hostId,
    ownerEligible: at.view.ownerEligible === true,
    recordedOwnerEligible: at.state.ownerEligible,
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

/** The chores one repository's `.config/jig.yaml` opts into, for documents and
 * checks that print them. */
export function choresOf(optIn: OwnerChoresOptIn) {
  return ownerChoreNames(optIn);
}

const USAGE =
  "usage: bun --no-env-file tools/hub-install/owner-chores.ts <enable|disable|renew|status> --host-config <host.json> [--publisher <publisher.json>] [--host <host-id>] [--installed <dir>] [--hub-config <file>]";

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
      },
    },
    USAGE,
  );
  const [command, ...extra] = positionals;
  if (
    !command ||
    !["enable", "disable", "renew", "status"].includes(command) ||
    extra.length > 0 ||
    !values["host-config"]
  )
    throw new HubInstallError(USAGE);
  const options: OwnerChoresOptions = {
    hostConfig: values["host-config"],
    ...(values.publisher ? { publisherFile: values.publisher } : {}),
    ...(values.host ? { hostId: values.host } : {}),
    ...(values.installed ? { installed: values.installed } : {}),
    ...(values["hub-config"] ? { hubConfig: values["hub-config"] } : {}),
  };
  if (command === "status") {
    const status = await ownerChoresStatus(options);
    console.log(
      `Owner chores on ${status.hostId}: ${
        status.ownerEligible ? "enabled" : "off"
      } at the Hub, ${status.recordedOwnerEligible ? "enabled" : "off"} recorded`,
    );
    for (const { repo, chores } of status.repositories)
      console.log(`  ${repo}: ${chores.join(", ")}`);
    if (status.grantExpiresAtMs !== undefined)
      console.log(
        `  grant ends ${Temporal.Instant.fromEpochMilliseconds(status.grantExpiresAtMs).toString()}`,
      );
    return 0;
  }
  const outcome =
    command === "enable"
      ? await enableOwnerChores(options)
      : command === "disable"
        ? await disableOwnerChores(options)
        : await renewOwnerChores(options);
  console.log(
    `Owner chores on ${outcome.hostId}: ${
      outcome.ownerEligible ? "enabled" : "off"
    }`,
  );
  if (outcome.grantRevision !== undefined)
    console.log(`  grant revision ${outcome.grantRevision}`);
  if (outcome.grantExpiresAtMs !== undefined)
    console.log(
      `  grant ends ${Temporal.Instant.fromEpochMilliseconds(outcome.grantExpiresAtMs).toString()}`,
    );
  if (command === "enable" && outcome.checkedTokens.length > 0)
    console.log(
      `  checked token rights for ${outcome.checkedTokens.join(", ")}`,
    );
  for (const { repo, chores } of outcome.repositories)
    console.log(`  ${repo}: ${chores.join(", ")}`);
  return 0;
}

if (import.meta.main) cli(main);
