// Scope: a loopback stand-in for one Jira Cloud site, beside the stand-ins for
// GitHub and Linear. It refuses a request that Atlassian's OpenAPI description
// does not allow, and checks each of its own replies against that description.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import {
  openLinearHub,
  PICKUP_LABEL,
  REPO,
  REPO_ID,
} from "./hub-linear-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import openApi from "./jira-cloud-openapi.json";

export const CLOUD_ID = "11111111-2222-3333-4444-555555555555";
export const JIRA_INSTANCE = `jira.${CLOUD_ID}`;
export const JIRA_PARTITION = trackerPartition(JIRA_INSTANCE);
export const SITE = "https://example.atlassian.net";
export const PROJECT_ID = "10001";
export const OTHER_PROJECT_ID = "10002";
export const JIRA_TOKEN = "example-jira-access-token-001";
const HOST = "api.atlassian.com";
const BASE = `/ex/jira/${CLOUD_ID}`;

export interface StandInJiraIssue {
  readonly id: string;
  readonly key: string;
  readonly projectId: string;
  readonly createdMs: number;
  readonly updatedMs: number;
  /** Until when the search still leaves this change out. */
  readonly indexedMs: number;
  readonly fields: Readonly<Record<string, unknown>>;
}

const STATUSES = {
  new: { id: "1", name: "To Do" },
  indeterminate: { id: "3", name: "In Progress" },
  done: { id: "5", name: "Done" },
} as const;

export const status = (key: keyof typeof STATUSES) => ({
  ...STATUSES[key],
  statusCategory: { id: 2, key, name: STATUSES[key].name },
});

/** A link that says `key` blocks the issue that carries it. */
export const blockedBy = (
  id: string,
  key: string,
  category: keyof typeof STATUSES = "new",
) => ({
  id: `link-${id}`,
  type: {
    id: "10000",
    name: "Blocks",
    inward: "is blocked by",
    outward: "blocks",
  },
  inwardIssue: { id, key, fields: { status: status(category) } },
});

/** Jira writes its times with an offset and without a colon in it. */
export const jiraTime = (ms: number) =>
  Temporal.Instant.fromEpochMilliseconds(ms)
    .toString({ fractionalSecondDigits: 3 })
    .replace("Z", "+0000");

export function jiraIssue(
  number: number,
  updatedMs: number,
  fields: Readonly<Record<string, unknown>> = {},
  rest: Partial<StandInJiraIssue> = {},
): StandInJiraIssue {
  return {
    id: String(20_000 + number),
    key: `PROJ-${number}`,
    projectId: PROJECT_ID,
    createdMs: number,
    updatedMs,
    indexedMs: 0,
    fields: {
      summary: `Issue ${number}`,
      status: status("new"),
      resolution: null,
      resolutiondate: null,
      statuscategorychangedate: null,
      issuetype: { id: "10002", name: "Task", subtask: false },
      priority: { id: "3", name: "Medium" },
      labels: [PICKUP_LABEL],
      assignee: null,
      issuelinks: [],
      ...fields,
    },
    ...rest,
  };
}

const ajv = new Ajv({ strict: false, allErrors: true });
ajv.addSchema({ $id: "jira", components: { schemas: openApi.schemas } });

function requireShape(schema: string, value: unknown) {
  const check = ajv.getSchema(`jira#/components/schemas/${schema}`);
  if (!check?.(value))
    throw new HubFixtureError(
      `not a ${schema} of Jira's API: ${ajv.errorsText(check?.errors)}`,
    );
}

/** The description leaves an issue's own fields open and describes each value. */
function requireFields(fields: Readonly<Record<string, unknown>>) {
  const each = {
    status: "StatusDetails",
    priority: "Priority",
    assignee: "UserDetails",
    issuetype: "IssueTypeDetails",
    resolution: "Resolution",
  };
  for (const [field, schema] of Object.entries(each))
    if (fields[field]) requireShape(schema, fields[field]);
  // A link in an issue shows one side. Only a new link needs both.
  for (const link of (fields.issuelinks as object[] | undefined) ?? [])
    requireShape("IssueLink", { outwardIssue: {}, inwardIssue: {}, ...link });
}

type JiraPath = keyof typeof openApi.paths;

const PATHS: readonly (readonly [RegExp, JiraPath])[] = [
  [/^\/rest\/api\/3\/myself$/, "/rest/api/3/myself"],
  [/^\/rest\/api\/3\/search\/jql$/, "/rest/api/3/search/jql"],
  [/^\/rest\/api\/3\/issue\/([^/]+)$/, "/rest/api/3/issue/{issueIdOrKey}"],
  [
    /^\/rest\/api\/3\/project\/([^/]+)$/,
    "/rest/api/3/project/{projectIdOrKey}",
  ],
];

/** The described path of a request, once its parameters are allowed there. */
function described(url: URL) {
  const path = url.pathname.slice(BASE.length);
  for (const [form, name] of PATHS) {
    const match = form.exec(path);
    if (!match) continue;
    const { parameters, reply } = openApi.paths[name];
    for (const [key, value] of url.searchParams) {
      const known = parameters.find(
        (one) => one.name === key && one.in === "query",
      );
      if (!known || (known.type === "integer" && !/^\d+$/.test(value)))
        throw new HubFixtureError(`Jira's API has no such parameter: ${key}`);
    }
    return { name, reply, item: decodeURIComponent(match[1] ?? "") };
  }
  throw new HubFixtureError(`Jira's API was asked for ${path}`);
}

export interface JiraRequest {
  readonly path: JiraPath;
  readonly item: string;
  readonly query: Readonly<Record<string, string>>;
  readonly authorization: string | null;
}

type Listed = (issue: StandInJiraIssue) => boolean;

const DAY = 86_400_000;

/** A search time as Jira reads it: on the clock of the profile. Of two moments
 * with one name it takes the later, the one that could lose a change. */
const searchedMs = (written: string, timeZone: string) =>
  Temporal.PlainDateTime.from(written.replace(" ", "T")).toZonedDateTime(
    timeZone,
    { disambiguation: "later" },
  ).epochMilliseconds;

/** The few conditions the Hub writes. Another one is refused, as by Jira. */
function condition(text: string, timeZone: string, nowMs: number): Listed {
  const project = /^project = (\d+)$/.exec(text)?.[1];
  if (project) return (issue) => issue.projectId === project;
  if (text === "statusCategory != Done")
    return ({ fields }) =>
      (fields.status as ReturnType<typeof status>).statusCategory.key !==
      "done";
  const label = /^labels = "([^"\\]+)"$/.exec(text)?.[1];
  if (label) return ({ fields }) => (fields.labels as string[]).includes(label);
  const since = /^updated >= "(\d{4}-\d\d-\d\d \d\d:\d\d)"$/.exec(text)?.[1];
  if (since) {
    const sinceMs = searchedMs(since, timeZone);
    return ({ updatedMs }) => updatedMs >= sinceMs;
  }
  const days = /^updated >= "-(\d+)d"$/.exec(text)?.[1];
  if (days) return ({ updatedMs }) => updatedMs >= nowMs - Number(days) * DAY;
  const either = /^\((.+) OR (.+)\)$/.exec(text)?.slice(1);
  if (either) {
    const each = either.map((one) => condition(one, timeZone, nowMs));
    return (issue) => each.some((holds) => holds(issue));
  }
  throw new HubFixtureError(`Jira cannot read this condition: ${text}`);
}

type Override = (
  request: JiraRequest,
) => Response | undefined | Promise<Response | undefined>;

export function startStandInJira(options: { pageSize?: number } = {}) {
  const issues = new Map<string, StandInJiraIssue>();
  const requests: JiraRequest[] = [];
  const faults: string[] = [];
  const state = {
    token: JIRA_TOKEN,
    timeZone: "Europe/Amsterdam",
    nowMs: () => 0,
    override: undefined as Override | undefined,
  };

  const shown = (issue: StandInJiraIssue, names: readonly string[]) => {
    const { id, key, projectId, updatedMs } = issue;
    const all: Record<string, unknown> = {
      ...issue.fields,
      project: { id: projectId, key: key.replace(/-\d+$/, "") },
      updated: jiraTime(updatedMs),
    };
    const fields = Object.fromEntries(
      Object.entries(all).filter(([name]) => names.includes(name)),
    );
    requireFields(fields);
    return names.join() === "id" ? { id } : { id, key, fields };
  };

  function search(query: JiraRequest["query"]) {
    const [where = "", order = ""] = (query.jql ?? "").split(" ORDER BY ");
    const conditions = where
      .split(" AND ")
      .map((text) => condition(text, state.timeZone, state.nowMs()));
    const newestFirst = order === "updated DESC, key DESC";
    if (!newestFirst && order !== "created ASC, key ASC")
      throw new HubFixtureError(`Jira cannot sort by this: ${order}`);
    const found = [...issues.values()]
      .filter(({ indexedMs }) => indexedMs <= state.nowMs())
      .filter((issue) => conditions.every((holds) => holds(issue)))
      .sort((a, b) =>
        newestFirst ? b.updatedMs - a.updatedMs : a.createdMs - b.createdMs,
      );
    const start = Number(query.nextPageToken?.replace("after-", "") ?? 0);
    const end =
      start + Math.min(options.pageSize ?? 50, Number(query.maxResults));
    const isLast = end >= found.length;
    return {
      issues: found
        .slice(start, end)
        .map((issue) => shown(issue, (query.fields ?? "id").split(","))),
      isLast,
      ...(isLast ? {} : { nextPageToken: `after-${end}` }),
    };
  }

  function bodyOf({ path, item, query }: JiraRequest): object | undefined {
    if (path === "/rest/api/3/myself")
      return { accountId: "5b10:example", timeZone: state.timeZone };
    if (path === "/rest/api/3/search/jql") return search(query);
    if (path === "/rest/api/3/project/{projectIdOrKey}")
      return item === PROJECT_ID ? { id: PROJECT_ID, key: "PROJ" } : undefined;
    const issue = [...issues.values()].find(
      ({ id, key }) => id === item || key === item,
    );
    return issue && shown(issue, (query.fields ?? "").split(","));
  }

  const refusal = (code: number) =>
    Response.json(
      { errorMessages: ["Not found"], errors: {} },
      { status: code },
    );

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(raw) {
      try {
        const url = new URL(raw.url);
        // Only the site's own address leads here. A client that another test
        // left behind can still ask at this port, and is not the Hub.
        if (!url.pathname.startsWith(`${BASE}/`)) return refusal(404);
        if (raw.method !== "GET")
          throw new HubFixtureError(`the Hub only reads Jira: ${raw.method}`);
        const { name, reply, item } = described(url);
        const request: JiraRequest = {
          path: name,
          item,
          query: Object.fromEntries(url.searchParams),
          authorization: raw.headers.get("authorization"),
        };
        requests.push(request);
        if (request.authorization !== `Bearer ${state.token}`)
          return refusal(401);
        const overridden = await state.override?.(request);
        if (overridden) return overridden;
        const body = bodyOf(request);
        if (!body) return refusal(404);
        requireShape(reply, body);
        return Response.json(body);
      } catch (error) {
        faults.push(String(error));
        return refusal(400);
      }
    },
  });
  return {
    url: server.url.href,
    issues,
    requests,
    /** What the description of Jira's API does not allow. */
    faults,
    state,
    put(...changed: readonly StandInJiraIssue[]) {
      for (const issue of changed) issues.set(issue.id, issue);
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true);
    },
  };
}

export const jiraConfig = (
  tokenFile: string,
  { callsPerHour = 5_000, hasTwoProjects = false } = {},
) => ({
  tokenFile,
  callsPerHour,
  cloudId: CLOUD_ID,
  site: SITE,
  projects: {
    [PROJECT_ID]: { key: "PROJ", repositoryId: REPO_ID },
    ...(hasTwoProjects
      ? { [OTHER_PROJECT_ID]: { key: "ELSE", repositoryId: REPO_ID } }
      : {}),
  },
  pickupLabel: PICKUP_LABEL,
});

/** A Hub that reads GitHub, Linear and one or two Jira projects bound to it. */
export async function openJiraHub(
  options: {
    pageSize?: number;
    hasToken?: boolean;
    callsPerHour?: number;
    hasTwoProjects?: boolean;
    /** A token file that something else keeps. */
    tokenFile?: string;
  } = {},
) {
  const jira = startStandInJira(options);
  let jiraTokenFile = "";
  const env = await openLinearHub({
    beside: {
      host: HOST,
      url: jira.url,
      sources(cwd) {
        jiraTokenFile = options.tokenFile ?? join(cwd, "jira-token");
        if (options.hasToken !== false && options.tokenFile === undefined)
          writeFileSync(jiraTokenFile, `${JIRA_TOKEN}\n`, { mode: 0o600 });
        return { jira: jiraConfig(jiraTokenFile, options) };
      },
    },
  });
  jira.state.nowMs = env.clock.wallMs;
  await env.hub.hub.addPartition(JIRA_PARTITION);
  await env.intake.bindings.bind(PROJECT_ID, "operator", REPO);
  if (options.hasTwoProjects)
    await env.intake.bindings.bind(OTHER_PROJECT_ID, "operator", REPO);
  return Object.assign(env, {
    jira,
    jiraTokenFile,
    async [Symbol.asyncDispose]() {
      await jira[Symbol.asyncDispose]();
      await env.close();
    },
  });
}
