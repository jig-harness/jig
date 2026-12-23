// Scope: the Hub source configuration and its binding. The installer adds
// one GitHub repository to hub.json, refuses a registry-managed source or
// a configuration that belongs to another token file, and asks the running
// Hub to bind only a source that is not already bound here.
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../lib/record.ts";
import { readSources } from "../../packages/hub/src/program/sources-config.ts";
import { mustRun, type Runner, runCommand } from "./commands.ts";
import { readJson, writeConfigFile } from "./config.ts";
import type { GithubRepositoryIdentity } from "./credentials.ts";
import type { HubInstallPaths } from "./layout.ts";
import { waitForHubReady } from "./hub.ts";
import { HubInstallError } from "./staging.ts";

const WEBHOOK_PLACEHOLDER_CALLS_PER_HOUR = 1200;

function stringRepositoryEntry(
  value: unknown,
): value is Record<string, unknown> {
  return isRecord(value);
}

export interface HubSourceUpdate {
  readonly document: Record<string, unknown>;
  readonly changed: boolean;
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
  const existingSources = document.sources;
  if (existingSources !== undefined && !isRecord(existingSources))
    throw new HubInstallError(
      "The existing sources in hub.json are not an object",
    );
  const sources: Record<string, unknown> = { ...(existingSources ?? {}) };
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
  const existingGithub = sources.github;
  if (existingGithub !== undefined && !isRecord(existingGithub))
    throw new HubInstallError(
      "The existing github source in hub.json is not an object",
    );
  if (existingGithub !== undefined && Object.hasOwn(existingGithub, "owners"))
    throw new HubInstallError(
      "The existing github source names owners; this installer manages one tokenFile",
    );
  const github: Record<string, unknown> = { ...(existingGithub ?? {}) };
  if (github.tokenFile !== undefined && github.tokenFile !== paths.hubReadToken)
    throw new HubInstallError(
      "The existing github source uses another token file; refusing to replace it",
    );
  const repositories =
    github.repositories === undefined ? [] : github.repositories;
  if (!Array.isArray(repositories))
    throw new HubInstallError(
      "The existing github repositories in hub.json are not a list",
    );
  const slug = `${repository.owner}/${repository.name}`.toLowerCase();
  let found: Record<string, unknown> | undefined;
  for (const entry of repositories) {
    if (!stringRepositoryEntry(entry))
      throw new HubInstallError(
        "The existing github repositories in hub.json are not objects",
      );
    const entrySlug =
      typeof entry.owner === "string" && typeof entry.name === "string"
        ? `${entry.owner}/${entry.name}`.toLowerCase()
        : undefined;
    const sameId =
      entry.repositoryId !== undefined &&
      String(entry.repositoryId) === repository.repositoryId;
    if (entrySlug === slug || sameId) {
      if (
        entrySlug !== slug ||
        String(entry.repositoryId) !== repository.repositoryId ||
        String(entry.ownerId) !== repository.ownerId
      )
        throw new HubInstallError(
          `The existing github source names another repository for ${slug}`,
        );
      found = entry;
      break;
    }
  }
  const nextRepositories = [...repositories];
  if (found === undefined)
    nextRepositories.push({
      owner: repository.owner,
      ownerId: repository.ownerId,
      name: repository.name,
      repositoryId: repository.repositoryId,
    });
  const nextGithub: Record<string, unknown> = {
    ...github,
    tokenFile: paths.hubReadToken,
    repositories: nextRepositories,
  };
  if (nextGithub.webhookSecretFiles === undefined)
    nextGithub.webhookSecretFiles = [paths.webhookSecret];
  else if (
    Array.isArray(nextGithub.webhookSecretFiles) &&
    nextGithub.webhookSecretFiles.length === 0
  )
    nextGithub.webhookSecretFiles = [paths.webhookSecret];
  if (nextGithub.callsPerHour === undefined)
    nextGithub.callsPerHour = WEBHOOK_PLACEHOLDER_CALLS_PER_HOUR;
  sources.github = nextGithub;
  const next: Record<string, unknown> = { ...document, sources };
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
  return { document: next, changed: !isDeepStrictEqual(document, next) };
}

export interface BindingRow {
  readonly repository?: unknown;
  readonly repositoryId?: unknown;
  readonly mode?: unknown;
  readonly pinnedInstanceId?: unknown;
  readonly authorityGeneration?: unknown;
  readonly boundToThisHub?: unknown;
}

export interface BindingList {
  readonly instanceId?: unknown;
  readonly github?: readonly BindingRow[];
}

export type BindingState = "bound" | "another" | "unbound";

export function parseBindingList(stdout: string): BindingList {
  const lines = stdout
    .trim()
    .split("\n")
    .filter((line) => line.trim());
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    const line = lines[at] ?? "";
    if (!line.trimStart().startsWith("{")) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(value)) continue;
    if (value.github !== undefined && !Array.isArray(value.github))
      throw new HubInstallError("The hub bindings list is not readable");
    return value as BindingList;
  }
  throw new HubInstallError(
    "The hub did not answer its source bindings list with JSON",
  );
}

export function bindingState(
  list: BindingList,
  repository: GithubRepositoryIdentity,
  instanceId: string,
): BindingState {
  const rows = list.github ?? [];
  const row = rows.find((entry) => {
    if (!isRecord(entry)) return false;
    const slug =
      typeof entry.repository === "string"
        ? entry.repository.toLowerCase()
        : "";
    return (
      slug === `${repository.owner}/${repository.name}`.toLowerCase() ||
      String(entry.repositoryId) === repository.repositoryId
    );
  });
  if (row === undefined) return "unbound";
  if (
    row.boundToThisHub === true &&
    (row.pinnedInstanceId === undefined || row.pinnedInstanceId === instanceId)
  )
    return "bound";
  if (
    row.mode === "managed" &&
    row.pinnedInstanceId !== undefined &&
    row.pinnedInstanceId !== instanceId
  )
    return "another";
  return "unbound";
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

function hubCommand(options: HubSourceRunner, args: readonly string[]) {
  return [
    options.bun,
    "--no-env-file",
    "--no-install",
    `${options.installed}/hub/main.js`,
    ...args,
  ];
}

function hubOptions(options: HubSourceRunner) {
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

export function listHubBindings(options: HubSourceRunner): BindingList {
  const ran = mustRun(
    options.runner,
    hubCommand(options, [
      "bind-source",
      options.paths.hubConfig,
      "list",
      "--json",
    ]),
    "Listing the hub's source bindings",
    hubOptions(options),
  );
  return parseBindingList(ran.stdout);
}

export function bindHubSource(
  options: HubSourceRunner,
  repository: GithubRepositoryIdentity,
): void {
  mustRun(
    options.runner,
    hubCommand(options, [
      "bind-source",
      options.paths.hubConfig,
      "bind",
      `${repository.owner}/${repository.name}`,
    ]),
    `Binding ${repository.owner}/${repository.name} to the hub`,
    hubOptions(options),
  );
}

export function restartHub(options: HubSourceRunner): void {
  mustRun(
    options.runner,
    ["systemctl", "restart", "jig-hub.service"],
    "Restarting the hub",
    { timeoutMs: 60_000 },
  );
}

export async function configureHubSource(
  options: HubSourceRunner,
  repository: GithubRepositoryIdentity,
  instanceId: string,
  waitMs = 30_000,
): Promise<{ readonly changed: boolean; readonly bound: boolean }> {
  const existing = readJson(options.paths.hubConfig);
  if (existing === undefined)
    throw new HubInstallError(
      `The hub configuration is missing at ${options.paths.hubConfig}`,
    );
  const configuredInstance =
    isRecord(existing) && typeof existing.instanceId === "string"
      ? existing.instanceId
      : instanceId;
  const update = withGithubSource(existing, repository, options.paths);
  if (update.changed) writeConfigFile(options.paths.hubConfig, update.document);
  if (!update.changed) {
    const before = listHubBindings(options);
    const state = bindingState(before, repository, configuredInstance);
    if (state === "another")
      throw new HubInstallError(
        `Another hub has bound ${repository.owner}/${repository.name}; refusing to take it over`,
      );
    if (state === "bound") return { changed: false, bound: true };
  }
  restartHub(options);
  if (options.waitForReady !== undefined)
    await options.waitForReady(options.paths.feedSocket, waitMs);
  else if (options.runner === runCommand)
    await waitForHubReady(options.paths.feedSocket, waitMs);
  const after = listHubBindings(options);
  let state = bindingState(after, repository, configuredInstance);
  if (state === "another")
    throw new HubInstallError(
      `Another hub has bound ${repository.owner}/${repository.name}; refusing to take it over`,
    );
  if (state === "unbound") {
    bindHubSource(options, repository);
    const verified = listHubBindings(options);
    state = bindingState(verified, repository, configuredInstance);
    if (state !== "bound")
      throw new HubInstallError(
        `The hub did not bind ${repository.owner}/${repository.name}`,
      );
  }
  return { changed: update.changed, bound: true };
}

export const githubSourceConfig = withGithubSource;
export const addGithubSource = withGithubSource;
export const bindSource = bindHubSource;
export const listSourceBindings = listHubBindings;
export const sourceBinding = bindingState;
export const readSourceBindings = parseBindingList;
