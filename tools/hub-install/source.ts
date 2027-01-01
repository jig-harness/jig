// Scope: the Hub source configuration and its binding. The installer adds
// one GitHub repository to hub.json, refuses a registry-managed source or
// a configuration that belongs to another token file, reconciles pending
// restarts, and asks the running Hub to bind only an unbound source.
import { lstatSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../lib/record.ts";
import { readSources } from "../../packages/hub/src/program/sources-config.ts";
import { mustRun, type Runner, runCommand, writeWhole } from "./commands.ts";
import { readJson, writeConfigFile } from "./config.ts";
import type { GithubRepositoryIdentity } from "./credentials.ts";
import { waitForHubReady } from "./hub.ts";
import type { HubInstallPaths } from "./layout.ts";
import { HubInstallError } from "./staging.ts";

const WEBHOOK_PLACEHOLDER_CALLS_PER_HOUR = 1200;

export interface HubSourceUpdate {
  readonly document: Record<string, unknown>;
  readonly changed: boolean;
}

function assertNoOwnerRegistry(
  sources: Record<string, unknown>,
  repository: GithubRepositoryIdentity,
): void {
  const registries = sources.registries;
  if (
    Array.isArray(registries) &&
    registries.some(
      (entry) => isRecord(entry) && entry.ownerId === repository.ownerId,
    )
  )
    throw new HubInstallError(
      `The owner ${repository.owner} has a registry in hub.json; this installer does not bind a registry-managed source`,
    );
}

function existingGithubConfig(
  sources: Record<string, unknown>,
  paths: HubInstallPaths,
): Record<string, unknown> {
  const existing = sources.github;
  if (existing !== undefined && !isRecord(existing))
    throw new HubInstallError(
      "The existing github source in hub.json is not an object",
    );
  if (existing !== undefined && Object.hasOwn(existing, "owners"))
    throw new HubInstallError(
      "The existing github source names owners; this installer manages one tokenFile",
    );
  const github: Record<string, unknown> = { ...(existing ?? {}) };
  if (github.tokenFile !== undefined && github.tokenFile !== paths.hubReadToken)
    throw new HubInstallError(
      "The existing github source uses another token file; refusing to replace it",
    );
  return github;
}

function matchesRepositoryEntry(
  entry: Record<string, unknown>,
  repository: GithubRepositoryIdentity,
  slug: string,
): boolean {
  const entrySlug =
    typeof entry.owner === "string" && typeof entry.name === "string"
      ? `${entry.owner}/${entry.name}`.toLowerCase()
      : undefined;
  const sameId =
    entry.repositoryId !== undefined &&
    String(entry.repositoryId) === repository.repositoryId;
  if (entrySlug !== slug && !sameId) return false;
  if (
    entrySlug !== slug ||
    String(entry.repositoryId) !== repository.repositoryId ||
    String(entry.ownerId) !== repository.ownerId
  )
    throw new HubInstallError(
      `The existing github source names another repository for ${slug}`,
    );
  return true;
}

function mergeRepositories(
  raw: unknown,
  repository: GithubRepositoryIdentity,
): unknown[] {
  const repositories = raw === undefined ? [] : raw;
  if (!Array.isArray(repositories))
    throw new HubInstallError(
      "The existing github repositories in hub.json are not a list",
    );
  const slug = `${repository.owner}/${repository.name}`.toLowerCase();
  let found = false;
  for (const entry of repositories) {
    if (!isRecord(entry))
      throw new HubInstallError(
        "The existing github repositories in hub.json are not objects",
      );
    if (matchesRepositoryEntry(entry, repository, slug)) {
      found = true;
      break;
    }
  }
  const next = [...repositories];
  if (!found)
    next.push({
      owner: repository.owner,
      ownerId: repository.ownerId,
      name: repository.name,
      repositoryId: repository.repositoryId,
    });
  return next;
}

function nextGithubSection(
  github: Record<string, unknown>,
  repositories: unknown[],
  paths: HubInstallPaths,
): Record<string, unknown> {
  const existingSecrets = github.webhookSecretFiles;
  const needsPlaceholderSecret =
    existingSecrets === undefined ||
    (Array.isArray(existingSecrets) && existingSecrets.length === 0);
  return {
    ...github,
    tokenFile: paths.hubReadToken,
    repositories,
    ...(needsPlaceholderSecret
      ? { webhookSecretFiles: [paths.webhookSecret] }
      : {}),
    ...(github.callsPerHour === undefined
      ? { callsPerHour: WEBHOOK_PLACEHOLDER_CALLS_PER_HOUR }
      : {}),
  };
}

function verifySources(sources: Record<string, unknown>): void {
  try {
    readSources(sources);
  } catch (error) {
    if (error instanceof HubInstallError) throw error;
    throw new HubInstallError(
      `The updated sources in hub.json are invalid: ${
        error instanceof Error ? error.message : "not readable"
      }`,
    );
  }
}

/** Add the repository and its token file to hub.json, keeping every other
 * setting, or return the same document when it already matches. */
export function withGithubSource(
  document: unknown,
  repository: GithubRepositoryIdentity,
  paths: HubInstallPaths,
): HubSourceUpdate {
  if (!isRecord(document))
    throw new HubInstallError("The existing hub.json is not a JSON object");
  if (document.sources !== undefined && !isRecord(document.sources))
    throw new HubInstallError(
      "The existing sources in hub.json are not an object",
    );
  const sources: Record<string, unknown> = { ...(document.sources ?? {}) };
  assertNoOwnerRegistry(sources, repository);
  const github = existingGithubConfig(sources, paths);
  const repositories = mergeRepositories(github.repositories, repository);
  sources.github = nextGithubSection(github, repositories, paths);
  verifySources(sources);
  const next: Record<string, unknown> = { ...document, sources };
  return { document: next, changed: !isDeepStrictEqual(document, next) };
}

export interface HubBindingRow {
  readonly source: string;
  readonly state: string;
  readonly bindings?: string;
  readonly otherHub?: string;
}

export type BindingLookup =
  | { readonly kind: "bound" }
  | { readonly kind: "unbound" }
  | { readonly kind: "missing" }
  | {
      readonly kind: "refused";
      readonly state: string;
      readonly otherHub?: string;
    };

function parseBindingRow(entry: unknown): HubBindingRow {
  if (
    !isRecord(entry) ||
    typeof entry.source !== "string" ||
    typeof entry.state !== "string" ||
    (entry.bindings !== undefined && typeof entry.bindings !== "string") ||
    (entry.otherHub !== undefined && typeof entry.otherHub !== "string")
  )
    throw new HubInstallError("The hub bindings list is not readable");
  return {
    source: entry.source,
    state: entry.state,
    ...(entry.bindings === undefined ? {} : { bindings: entry.bindings }),
    ...(entry.otherHub === undefined ? {} : { otherHub: entry.otherHub }),
  };
}

export function parseBindingList(stdout: string): readonly HubBindingRow[] {
  const lines = stdout
    .trim()
    .split("\n")
    .filter((line) => line.trim());
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    const line = lines[at] ?? "";
    if (!line.trimStart().startsWith("[")) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(value)) continue;
    return value.map(parseBindingRow);
  }
  throw new HubInstallError(
    "The hub did not answer its source bindings list with JSON",
  );
}

export function bindingState(
  rows: readonly HubBindingRow[],
  repository: GithubRepositoryIdentity,
): BindingLookup {
  const wanted = `${repository.owner}/${repository.name}`.toLowerCase();
  const row = rows.find((entry) => entry.source.toLowerCase() === wanted);
  if (row === undefined) return { kind: "missing" };
  if (row.state === "served") return { kind: "bound" };
  if (row.state === "not-bound") return { kind: "unbound" };
  return {
    kind: "refused",
    state: row.state,
    ...(row.otherHub === undefined ? {} : { otherHub: row.otherHub }),
  };
}

function refusedStateError(
  repository: GithubRepositoryIdentity,
  state: Extract<BindingLookup, { readonly kind: "refused" }>,
): HubInstallError {
  const detail = state.otherHub
    ? `${state.state} (${state.otherHub})`
    : state.state;
  return new HubInstallError(
    `Cannot bind ${repository.owner}/${repository.name}: the hub reported state ${detail}`,
  );
}

export interface HubSourceRunner {
  readonly installed: string;
  readonly bun: string;
  readonly layout: { readonly hubHome: string; readonly runDir: string };
  readonly paths: HubInstallPaths;
  readonly hub: { readonly uid: number; readonly gid: number };
  readonly runner: Runner;
  readonly waitForReady?: (feedSocket: string, waitMs: number) => Promise<void>;
}

export function hubCommand(options: HubSourceRunner, args: readonly string[]) {
  return [
    options.bun,
    "--no-env-file",
    "--no-install",
    `${options.installed}/hub/main.js`,
    ...args,
  ];
}

/** The hub's account and its surroundings, for one command of the hub. */
export function hubOptions(options: HubSourceRunner) {
  return {
    cwd: `${options.installed}/hub`,
    uid: options.hub.uid,
    gid: options.hub.gid,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: options.layout.hubHome,
      XDG_RUNTIME_DIR: options.layout.runDir,
    },
    timeoutMs: 60_000,
  } as const;
}

export function listHubBindings(
  options: HubSourceRunner,
): readonly HubBindingRow[] {
  const ran = mustRun(
    options.runner,
    hubCommand(options, ["bind-source", options.paths.hubConfig, "list"]),
    "Listing the hub's source bindings",
    hubOptions(options),
  );
  return parseBindingList(ran.stdout);
}

/** Have the running hub serve a source of its settings, or serve it no more. */
export function changeHubBinding(
  options: HubSourceRunner,
  action: "bind" | "remove",
  source: string,
): void {
  mustRun(
    options.runner,
    hubCommand(options, [
      "bind-source",
      options.paths.hubConfig,
      action,
      source,
    ]),
    action === "bind"
      ? `Binding ${source} to the hub`
      : `Removing the hub's binding of ${source}`,
    hubOptions(options),
  );
}

export const bindHubSource = (
  options: HubSourceRunner,
  { owner, name }: GithubRepositoryIdentity,
): void => changeHubBinding(options, "bind", `${owner}/${name}`);

export function restartHub(options: HubSourceRunner): void {
  mustRun(
    options.runner,
    ["systemctl", "restart", "jig-hub.service"],
    "Restarting the hub",
    { timeoutMs: 60_000 },
  );
}

function restartMarkerPath(hubConfig: string): string {
  return `${hubConfig}.restart-pending`;
}

function writeRestartMarker(path: string): void {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  writeWhole(path, "restart-pending\n", {
    mode: 0o600,
    ...(uid === undefined ? {} : { uid, gid: uid === 0 ? 0 : (gid ?? 0) }),
  });
}

async function restartAndAwaitHub(
  options: HubSourceRunner,
  marker: string,
  waitMs: number,
): Promise<void> {
  restartHub(options);
  if (options.waitForReady !== undefined)
    await options.waitForReady(options.paths.feedSocket, waitMs);
  else if (options.runner === runCommand)
    await waitForHubReady(options.paths.feedSocket, waitMs);
  rmSync(marker, { force: true });
}

/** Have the hub run with this document, also where a stop came in between. */
export async function replaceHubConfig(
  options: HubSourceRunner,
  document: Record<string, unknown>,
  waitMs: number,
): Promise<void> {
  const { hubConfig } = options.paths;
  const marker = restartMarkerPath(hubConfig);
  if (!isDeepStrictEqual(readJson(hubConfig), document)) {
    writeRestartMarker(marker);
    writeConfigFile(hubConfig, document);
  }
  if (lstatSync(marker, { throwIfNoEntry: false }) !== undefined)
    await restartAndAwaitHub(options, marker, waitMs);
}

function bindAndVerify(
  options: HubSourceRunner,
  repository: GithubRepositoryIdentity,
): void {
  bindHubSource(options, repository);
  const verified = bindingState(listHubBindings(options), repository);
  if (verified.kind === "refused")
    throw refusedStateError(repository, verified);
  if (verified.kind !== "bound")
    throw new HubInstallError(
      `The hub did not bind ${repository.owner}/${repository.name}`,
    );
}

export async function configureHubSource(
  options: HubSourceRunner,
  repository: GithubRepositoryIdentity,
  _instanceId?: string,
  waitMs = 30_000,
): Promise<{ readonly changed: boolean; readonly bound: boolean }> {
  const existing = readJson(options.paths.hubConfig);
  if (existing === undefined)
    throw new HubInstallError(
      `The hub configuration is missing at ${options.paths.hubConfig}`,
    );
  const update = withGithubSource(existing, repository, options.paths);
  const marker = restartMarkerPath(options.paths.hubConfig);
  if (update.changed) {
    writeRestartMarker(marker);
    writeConfigFile(options.paths.hubConfig, update.document);
  }
  const hasPendingRestart =
    update.changed ||
    lstatSync(marker, { throwIfNoEntry: false }) !== undefined;
  if (!hasPendingRestart) {
    const before = bindingState(listHubBindings(options), repository);
    if (before.kind === "refused") throw refusedStateError(repository, before);
    if (before.kind === "bound") return { changed: false, bound: true };
    if (before.kind === "unbound") {
      bindAndVerify(options, repository);
      return { changed: false, bound: true };
    }
  }
  await restartAndAwaitHub(options, marker, waitMs);
  const after = bindingState(listHubBindings(options), repository);
  if (after.kind === "refused") throw refusedStateError(repository, after);
  if (after.kind === "missing")
    throw new HubInstallError(
      `The hub did not load ${repository.owner}/${repository.name} after restarting`,
    );
  if (after.kind === "unbound") bindAndVerify(options, repository);
  return { changed: update.changed, bound: true };
}

export const githubSourceConfig = withGithubSource;
export const addGithubSource = withGithubSource;
export const bindSource = bindHubSource;
export const listSourceBindings = listHubBindings;
export const sourceBinding = bindingState;
export const readSourceBindings = parseBindingList;
