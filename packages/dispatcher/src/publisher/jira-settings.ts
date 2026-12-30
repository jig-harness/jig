// Scope: per-site Jira Cloud settings inside publisher.json. One private
// token file belongs to one site, and each served project names the GitHub
// repositories its work goes to and the status that a claim moves an issue to.
import { sourceKindOf } from "@jig/protocol/source-kind";
import { isAbsolute, resolve } from "node:path";
import { fail, record } from "./owner-files.ts";
import {
  exactKeys,
  namedRepositories,
  SETTING_NAME,
} from "./settings-repositories.ts";

/** The one host that takes an app's token for a site. */
const ATLASSIAN_API = "https://api.atlassian.com";

export interface JiraProjectSettings {
  /** The configured GitHub repositories (`owner/name`) that draft pull requests
   * go to: one, or those the Hub chooses among by the issue's labels. */
  readonly repositories: readonly string[];
  /** The name or ID of the status that a claim moves an issue to. */
  readonly inProgressStatus: string;
}

export interface JiraSiteSettings {
  /** Holds the access token of this site's write app, which another program
   * renews about once an hour. */
  readonly tokenFile: string;
  /** The Atlassian account that the token acts as. */
  readonly accountId: string;
  /** The site's address at Atlassian, without a slash at its end. */
  readonly base: string;
  /** By numeric project ID, which stays when somebody renames the key. */
  readonly projects: Readonly<Record<string, JiraProjectSettings>>;
}

/** By source instance: `jira.<cloud ID>`. */
export type JiraSettings = Readonly<Record<string, JiraSiteSettings>>;

/** As the sign-in on this machine has it. */
const INSTANCE = /^jira\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const PROJECT_ID = /^[1-9]\d{0,18}$/;
/** Never `-1`, which Jira takes for a project's default assignee. */
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;

/** Atlassian's address, or this machine's own in a test. */
function isApi({ origin, protocol, hostname }: URL): boolean {
  const isLocal =
    protocol === "http:" && ["127.0.0.1", "[::1]"].includes(hostname);
  return isLocal || origin === ATLASSIAN_API;
}

const SITE_PATH = "/ex/jira/";

/** Whether a site's token may go to this address: one that `baseOf` makes. */
export function isSiteBase(base: string): boolean {
  const url = URL.parse(base);
  return (
    url !== null &&
    isApi(url) &&
    base === `${url.origin}${url.pathname}` &&
    url.pathname.startsWith(SITE_PATH) &&
    INSTANCE.test(`jira.${url.pathname.slice(SITE_PATH.length)}`)
  );
}

/** The site is always the one that the settings are keyed by. */
function baseOf(api: unknown, cloudId: string): string {
  const url =
    api === undefined
      ? URL.parse(ATLASSIAN_API)
      : typeof api === "string"
        ? URL.parse(api)
        : null;
  if (!url || url.href !== `${url.origin}/`) return fail("jira.api");
  if (!isApi(url)) return fail("jira.api");
  return `${url.origin}${SITE_PATH}${cloudId}`;
}

function projectOf(
  value: unknown,
  configured: readonly string[],
): JiraProjectSettings {
  const raw = record(value, "jira.projects");
  exactKeys(raw, ["repository", "inProgressStatus"], "jira.projects");
  const { repository, inProgressStatus: status } = raw;
  if (typeof status !== "string" || !SETTING_NAME.test(status.trim()))
    return fail("jira.projects.inProgressStatus");
  return {
    repositories: namedRepositories(
      repository,
      configured,
      "jira.projects.repository",
    ),
    inProgressStatus: status.trim(),
  };
}

function siteOf(
  instanceId: string,
  value: unknown,
  configured: readonly string[],
  taken: Set<string>,
): JiraSiteSettings {
  const cloudId = INSTANCE.exec(instanceId)?.[1];
  if (cloudId === undefined || sourceKindOf(instanceId) !== "jira")
    return fail("jira.sourceInstanceId");
  const site = record(value, "jira");
  exactKeys(site, ["tokenFile", "accountId", "api", "projects"], "jira");
  const { tokenFile, accountId, api } = site;
  if (typeof tokenFile !== "string" || !isAbsolute(tokenFile))
    return fail("jira.tokenFile");
  const file = resolve(tokenFile);
  if (taken.has(file)) return fail("jira.tokenFile: another setting names it");
  taken.add(file);
  if (typeof accountId !== "string" || !ACCOUNT_ID.test(accountId))
    return fail("jira.accountId");
  const projects = Object.entries(record(site.projects, "jira.projects"));
  if (projects.length === 0) return fail("jira.projects");
  if (projects.some(([projectId]) => !PROJECT_ID.test(projectId)))
    return fail("jira.projectId");
  return {
    tokenFile: file,
    accountId,
    base: baseOf(api, cloudId),
    projects: Object.fromEntries(
      projects.map(([projectId, project]) => [
        projectId,
        projectOf(project, configured),
      ]),
    ),
  };
}

/** `otherFiles` are the private files that the other settings name. */
export function jiraSettings(
  value: unknown,
  repositories: readonly string[],
  otherFiles: readonly string[],
): JiraSettings | undefined {
  if (value === undefined) return undefined;
  const sites = Object.entries(record(value, "jira"));
  if (sites.length === 0) return fail("jira");
  const taken = new Set(otherFiles.map((file) => resolve(file)));
  return Object.fromEntries(
    sites.map(([instanceId, site]) => [
      instanceId,
      siteOf(instanceId, site, repositories, taken),
    ]),
  );
}
