// Scope: outbound HTTP clients for `bind-source`: a read/write GitHub API
// adapter for the source-binding registry and a strictly read-only Linear
// GraphQL client for workspace, state, user, and issue-eligibility checks.
// Credentials are never placed in errors or logs.
import type {
  CallFailure,
  GitHubApi,
} from "../adapters/source-bindings/github-calls.ts";
import {
  type Fields,
  fieldsOf,
} from "../adapters/source-bindings/answer-fields.ts";
import { errorsOf } from "../adapters/sources/http.ts";
import { nextPage } from "../adapters/sources/registry-api.ts";
import { object } from "../server/wire.ts";
import { readToken } from "./sources-config.ts";

const GITHUB_ORIGIN = "https://api.github.com";
const LINEAR_URL = "https://api.linear.app/graphql";
const GITHUB_MAX_PAGES = 20;
const LINEAR_TIMEOUT_MS = 20_000;
const LINEAR_MAX_BYTES = 4 << 20;
const LINEAR_MAX_PAGES = 10;
const CHECK_ISSUE_PAGES = 5;

export class BindSourceError extends Error {
  readonly setting: string;
  readonly exitCode: number;

  constructor(setting: string, message: string, exitCode = 1) {
    super(message);
    this.name = "BindSourceError";
    this.setting = setting;
    this.exitCode = exitCode;
  }
}

export interface LinearOrgInfo {
  readonly id: string;
  readonly name: string;
}

export interface LinearUserInfo {
  readonly id: string;
  readonly displayName: string;
}

export interface LinearTeamInfo {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly archivedAt: string | null;
}

export interface LinearStateInfo {
  readonly id: string;
  readonly name: string;
  readonly type: string;
}

export interface LinearWorkspaceInfo {
  readonly organization: LinearOrgInfo;
  readonly viewer: LinearUserInfo;
  readonly teams: readonly LinearTeamInfo[];
}

export interface LinearIssueBlocker {
  readonly id: string;
  readonly identifier: string;
  readonly teamId: string | undefined;
  readonly trashed: boolean;
  readonly stateType: string;
}

export interface LinearCheckIssue {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly priority: number | null;
  readonly trashed: boolean;
  readonly team: LinearTeamInfo;
  readonly state: LinearStateInfo;
  readonly assignee: LinearUserInfo | null;
  readonly labels: readonly string[];
  readonly labelsTruncated: boolean;
  readonly blockers: readonly LinearIssueBlocker[];
  readonly blockersTruncated: boolean;
}

export interface LinearCheckClient {
  readWorkspace(): Promise<LinearWorkspaceInfo>;
  readTeamStates(teamId: string): Promise<readonly LinearStateInfo[]>;
  readUser(userId: string): Promise<LinearUserInfo | null>;
  readTeamIssues(teamId: string): Promise<{
    readonly issues: readonly LinearCheckIssue[];
    readonly truncated: boolean;
  }>;
  readLabeledIssues(label: string): Promise<{
    readonly issues: readonly LinearCheckIssue[];
    readonly truncated: boolean;
  }>;
}

const WORKSPACE_QUERY = `query JigLinearWorkspace($after: String, $includeArchived: Boolean) {
  organization { id name }
  viewer { id displayName }
  teams(first: 100, after: $after, includeArchived: $includeArchived) {
    nodes { id key name archivedAt }
    pageInfo { hasNextPage endCursor }
  }
}`;

const TEAM_STATES_QUERY = `query JigLinearTeamStates($team: String!, $after: String) {
  organization { id }
  team(id: $team) {
    id
    key
    name
    states(first: 100, after: $after) {
      nodes { id name type }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const USER_QUERY = `query JigLinearUser($id: String!) {
  organization { id }
  user(id: $id) { id displayName }
}`;

const ISSUE_FIELDS = `
  id
  identifier
  title
  priority
  trashed
  team { id key name archivedAt }
  state { id name type }
  assignee { id displayName }
  labels(first: 32) { nodes { name } pageInfo { hasNextPage } }
  inverseRelations(first: 16) {
    nodes { type issue { id identifier trashed team { id } state { type } } }
    pageInfo { hasNextPage }
  }
`;

const TEAM_ISSUES_QUERY = `query JigLinearCheckTeamIssues($team: String!, $after: String, $orderBy: PaginationOrderBy) {
  organization { id }
  team(id: $team) {
    id
    key
    name
    issues(first: 25, after: $after, orderBy: $orderBy) {
      nodes {${ISSUE_FIELDS}}
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const LABELED_ISSUES_QUERY = `query JigLinearCheckLabeledIssues($filter: IssueFilter, $after: String, $orderBy: PaginationOrderBy) {
  organization { id }
  issues(first: 25, after: $after, orderBy: $orderBy, filter: $filter) {
    nodes {${ISSUE_FIELDS}}
    pageInfo { hasNextPage endCursor }
  }
}`;

const failCall = (code: string, reason: string) =>
  ({ ok: false, failure: { code, reason } }) as const;

function statusFailure(status: number, setting: string): CallFailure {
  if (status === 401 || status === 403)
    return {
      code: "unauthorized",
      reason: `GitHub denied the registry request (${status}); check ${setting}`,
    };
  if (status === 404)
    return {
      code: "not-found",
      reason: `GitHub answered 404 for the registry; check sources.registries and ${setting}`,
    };
  if (status === 429)
    return {
      code: "rate-limited",
      reason: "GitHub rate-limited the registry request",
    };
  if (status >= 500)
    return { code: "server-fault", reason: `GitHub answered ${status}` };
  return { code: "invalid", reason: `GitHub answered ${status}` };
}

function safeToken(tokenFile: string, setting: string, mode?: number): string {
  try {
    const value = readToken(tokenFile, mode);
    if (value === undefined)
      throw new BindSourceError(
        setting,
        `The token in ${setting} has expired; renew or replace it.`,
      );
    return value;
  } catch (error) {
    if (error instanceof BindSourceError) throw error;
    throw new BindSourceError(
      setting,
      `Could not read a valid token from ${setting} (check that the file exists, has mode 0600, and holds a non-empty token).`,
    );
  }
}

export function createBindGitHubApi(options: {
  readonly tokenFile: string;
  readonly setting: string;
  readonly nowMs: () => number;
  readonly fetch?: typeof fetch;
}): GitHubApi {
  const sendFetch = options.fetch ?? globalThis.fetch;

  async function request(
    url: string,
    bounds: { readonly signal: AbortSignal; readonly deadlineAt: number },
    init: { readonly method: string; readonly body?: Fields },
  ) {
    let bearer: string;
    try {
      bearer = safeToken(options.tokenFile, options.setting);
    } catch (error) {
      return failCall(
        "unauthorized",
        error instanceof Error ? error.message : `check ${options.setting}`,
      );
    }
    const remaining = Math.max(1, bounds.deadlineAt - options.nowMs());
    const signal = AbortSignal.any([
      bounds.signal,
      AbortSignal.timeout(remaining),
    ]);
    try {
      const response = await sendFetch(url, {
        method: init.method,
        keepalive: init.method.toUpperCase() === "GET",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${bearer}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(init.body === undefined
            ? {}
            : { "Content-Type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        redirect: "manual",
        signal,
      });
      const text = await response.text();
      if (!response.ok)
        return {
          ok: false as const,
          failure: statusFailure(response.status, options.setting),
        };
      return { ok: true as const, value: { text, headers: response.headers } };
    } catch {
      return failCall("unreachable", "could not reach GitHub registry API");
    }
  }

  return {
    async graphql({ query, variables, signal, deadlineAt }) {
      const answer = await request(
        `${GITHUB_ORIGIN}/graphql`,
        { signal, deadlineAt },
        { method: "POST", body: { query, variables } },
      );
      if (!answer.ok) return answer;
      let parsed: unknown;
      try {
        parsed = JSON.parse(answer.value.text);
      } catch {
        return failCall("invalid", "GitHub returned non-JSON for GraphQL");
      }
      const errors = errorsOf(parsed);
      if (errors.length > 0)
        return failCall(
          errors.every((type) => type === "NOT_FOUND")
            ? "not-found"
            : "invalid",
          "GitHub GraphQL answer carried errors",
        );
      return { ok: true, value: fieldsOf(parsed)?.data ?? null };
    },
    async rest({ method = "GET", path, body, signal, deadlineAt }) {
      const answer = await request(
        `${GITHUB_ORIGIN}/${path}`,
        { signal, deadlineAt },
        { method, ...(body === undefined ? {} : { body }) },
      );
      return answer.ok
        ? { ok: true, value: { body: answer.value.text } }
        : answer;
    },
    async pages({ path, signal, deadlineAt }) {
      const items: unknown[] = [];
      let url: string | null = `${GITHUB_ORIGIN}/${path}`;
      for (let page = 0; page < GITHUB_MAX_PAGES && url !== null; page += 1) {
        const answer = await request(
          url,
          { signal, deadlineAt },
          { method: "GET" },
        );
        if (!answer.ok) return answer;
        let parsed: unknown;
        try {
          parsed = JSON.parse(answer.value.text);
        } catch {
          return failCall("invalid", "GitHub returned non-JSON for list");
        }
        if (!Array.isArray(parsed))
          return failCall("invalid", "GitHub list answer is not an array");
        items.push(...parsed);
        const next = nextPage(answer.value.headers);
        if (next === undefined)
          return failCall(
            "invalid",
            "GitHub list pagination left api.github.com",
          );
        url = next;
      }
      return url === null
        ? { ok: true, value: items }
        : failCall("invalid", "GitHub list exceeded maximum pages");
    },
  };
}

const str = (value: unknown): string =>
  typeof value === "string" ? value : "";

async function readBoundedText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > LINEAR_MAX_BYTES)
      throw new BindSourceError(
        "sources.linear",
        "Linear returned an unexpectedly large response.",
      );
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function strictConnection(
  connection: Record<string, unknown> | undefined,
  label: string,
): { readonly nodes: readonly unknown[]; readonly nextCursor: string | null } {
  if (!connection || !Array.isArray(connection.nodes))
    throw new BindSourceError(
      "sources.linear",
      `Linear returned a malformed ${label} connection.`,
    );
  const info = object(connection.pageInfo);
  if (!info || typeof info.hasNextPage !== "boolean")
    throw new BindSourceError(
      "sources.linear",
      `Linear returned malformed ${label} pagination metadata.`,
    );
  if (!info.hasNextPage) return { nodes: connection.nodes, nextCursor: null };
  if (typeof info.endCursor !== "string" || info.endCursor.length === 0)
    throw new BindSourceError(
      "sources.linear",
      `Linear reported more ${label} pages without a valid cursor; refusing partial verification.`,
    );
  return { nodes: connection.nodes, nextCursor: info.endCursor };
}

function issuePageMeta(connection: Record<string, unknown> | undefined): {
  readonly nodes: readonly unknown[];
  readonly nextCursor: string | null;
  readonly malformed: boolean;
} {
  if (!connection || !Array.isArray(connection.nodes))
    return { nodes: [], nextCursor: null, malformed: true };
  const info = object(connection.pageInfo);
  if (!info || typeof info.hasNextPage !== "boolean")
    return { nodes: connection.nodes, nextCursor: null, malformed: true };
  if (!info.hasNextPage)
    return { nodes: connection.nodes, nextCursor: null, malformed: false };
  const cursor =
    typeof info.endCursor === "string" && info.endCursor.length > 0
      ? info.endCursor
      : null;
  return {
    nodes: connection.nodes,
    nextCursor: cursor,
    malformed: cursor === null,
  };
}

function parseAssignee(raw: unknown): LinearUserInfo | null {
  const assignee = object(raw);
  const id = str(assignee?.id);
  return id ? { id, displayName: str(assignee?.displayName) || id } : null;
}

function parseLabels(raw: unknown): {
  readonly labels: readonly string[];
  readonly truncated: boolean;
} {
  const conn = object(raw);
  const nodes = Array.isArray(conn?.nodes) ? conn.nodes : [];
  return {
    labels: nodes
      .map((entry) => str(object(entry)?.name))
      .filter((name) => name.length > 0),
    truncated: object(conn?.pageInfo)?.hasNextPage === true,
  };
}

function parseBlocker(entry: unknown): LinearIssueBlocker | undefined {
  const rel = object(entry);
  if (rel?.type !== "blocks") return undefined;
  const blocking = object(rel.issue);
  const id = str(blocking?.id);
  const identifier = str(blocking?.identifier);
  const teamId = str(object(blocking?.team)?.id) || undefined;
  const stateType = str(object(blocking?.state)?.type);
  return id && identifier && stateType
    ? { id, identifier, teamId, trashed: blocking?.trashed === true, stateType }
    : undefined;
}

function parseBlockers(raw: unknown): {
  readonly blockers: readonly LinearIssueBlocker[];
  readonly truncated: boolean;
} {
  const conn = object(raw);
  const nodes = Array.isArray(conn?.nodes) ? conn.nodes : [];
  return {
    blockers: nodes.flatMap((entry) => {
      const parsed = parseBlocker(entry);
      return parsed ? [parsed] : [];
    }),
    truncated: object(conn?.pageInfo)?.hasNextPage === true,
  };
}

function parsePriority(raw: unknown): number | null {
  return typeof raw === "number" &&
    Number.isSafeInteger(raw) &&
    raw >= 1 &&
    raw <= 4
    ? raw
    : null;
}

function parseArchivedAt(raw: unknown): string | null {
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function parseIssueNode(raw: unknown): LinearCheckIssue | undefined {
  const node = object(raw);
  const team = object(node?.team);
  const state = object(node?.state);
  const id = str(node?.id);
  const identifier = str(node?.identifier);
  const teamId = str(team?.id);
  const stateId = str(state?.id);
  if (!node || !team || !state || !id || !identifier || !teamId || !stateId)
    return undefined;
  const labels = parseLabels(node.labels);
  const blockers = parseBlockers(node.inverseRelations);
  return {
    id,
    identifier,
    title: str(node.title),
    priority: parsePriority(node.priority),
    trashed: node.trashed === true,
    team: {
      id: teamId,
      key: str(team.key),
      name: str(team.name),
      archivedAt: parseArchivedAt(team.archivedAt),
    },
    state: { id: stateId, name: str(state.name), type: str(state.type) },
    assignee: parseAssignee(node.assignee),
    labels: labels.labels,
    labelsTruncated: labels.truncated,
    blockers: blockers.blockers,
    blockersTruncated: blockers.truncated,
  };
}

function parseTeamNode(raw: unknown): LinearTeamInfo | undefined {
  const team = object(raw);
  const id = str(team?.id);
  const key = str(team?.key);
  return id && key
    ? {
        id,
        key,
        name: str(team?.name),
        archivedAt: parseArchivedAt(team?.archivedAt),
      }
    : undefined;
}

export function createLinearCheckClient(options: {
  readonly tokenFile: string;
  readonly organizationId: string;
  readonly fetch?: typeof fetch;
}): LinearCheckClient {
  const sendFetch = options.fetch ?? globalThis.fetch;

  async function query(
    document: string,
    variables: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!/^\s*query\b/.test(document))
      throw new BindSourceError(
        "sources.linear",
        "Internal guard: bind-source only sends read-only Linear queries.",
      );
    const token = safeToken(
      options.tokenFile,
      "sources.linear.tokenFile",
      0o600,
    );
    const auth = token.startsWith("lin_api_") ? token : `Bearer ${token}`;
    let response: Response;
    try {
      response = await sendFetch(LINEAR_URL, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: auth,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query: document, variables }),
        redirect: "manual",
        signal: AbortSignal.timeout(LINEAR_TIMEOUT_MS),
      });
    } catch {
      throw new BindSourceError(
        "sources.linear.tokenFile",
        "Could not reach Linear GraphQL API (https://api.linear.app/graphql).",
      );
    }
    if (response.status === 401 || response.status === 403)
      throw new BindSourceError(
        "sources.linear.tokenFile",
        `Linear rejected the read token in sources.linear.tokenFile (HTTP ${response.status}).`,
      );
    if (response.status === 429)
      throw new BindSourceError(
        "sources.linear.callsPerHour",
        "Linear rate-limited the read request (HTTP 429); try again later or lower sources.linear.callsPerHour.",
      );
    const raw = await readBoundedText(response);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BindSourceError(
        "sources.linear.tokenFile",
        `Linear returned a non-JSON reply (HTTP ${response.status}).`,
      );
    }
    const body = object(parsed);
    const errs = Array.isArray(body?.errors) ? body.errors : [];
    if (!response.ok || errs.length > 0)
      throw new BindSourceError(
        "sources.linear.tokenFile",
        `Linear GraphQL query failed (HTTP ${response.status}); verify sources.linear.tokenFile permissions and sources.linear.organizationId.`,
      );
    const data = object(body?.data);
    if (!data)
      throw new BindSourceError(
        "sources.linear.tokenFile",
        "Linear GraphQL reply had no data object.",
      );
    const actualOrg = str(object(data.organization)?.id);
    if (actualOrg !== options.organizationId)
      throw new BindSourceError(
        "sources.linear.organizationId",
        `Linear read token in sources.linear.tokenFile belongs to organization "${actualOrg || "unknown"}", not sources.linear.organizationId ("${options.organizationId}").`,
      );
    return data;
  }

  async function readIssuePages(
    fetchPage: (
      after: string | null,
    ) => Promise<Record<string, unknown> | undefined>,
  ) {
    const issues: LinearCheckIssue[] = [];
    let after: string | null = null;
    let truncated = false;
    for (let page = 0; page < CHECK_ISSUE_PAGES; page += 1) {
      const { nodes, nextCursor, malformed } = issuePageMeta(
        await fetchPage(after),
      );
      if (malformed) truncated = true;
      for (const raw of nodes) {
        const parsed = parseIssueNode(raw);
        if (parsed) issues.push(parsed);
        else truncated = true;
      }
      after = nextCursor;
      if (after === null) break;
      if (page === CHECK_ISSUE_PAGES - 1) truncated = true;
    }
    return { issues, truncated };
  }

  return {
    async readWorkspace() {
      const teams: LinearTeamInfo[] = [];
      let organization: LinearOrgInfo | undefined;
      let viewer: LinearUserInfo | undefined;
      let after: string | null = null;
      for (let page = 0; page < LINEAR_MAX_PAGES; page += 1) {
        const data = await query(WORKSPACE_QUERY, {
          after,
          includeArchived: true,
        });
        const org = object(data.organization);
        organization ??= { id: str(org?.id), name: str(org?.name) };
        viewer ??= parseAssignee(data.viewer) ?? undefined;
        const { nodes, nextCursor } = strictConnection(
          object(data.teams),
          "workspace teams",
        );
        for (const raw of nodes) {
          const team = parseTeamNode(raw);
          if (!team)
            throw new BindSourceError(
              "sources.linear",
              "Linear returned a malformed team entry in workspace listing.",
            );
          teams.push(team);
        }
        after = nextCursor;
        if (after === null) break;
      }
      if (after !== null)
        throw new BindSourceError(
          "sources.linear",
          `Linear returned more than ${LINEAR_MAX_PAGES} pages of teams; refusing partial team lookup.`,
        );
      if (!organization?.id || !viewer?.id)
        throw new BindSourceError(
          "sources.linear.tokenFile",
          "Linear workspace reply omitted organization or viewer identity.",
        );
      return { organization, viewer, teams };
    },

    async readTeamStates(teamId) {
      const states: LinearStateInfo[] = [];
      let after: string | null = null;
      for (let page = 0; page < LINEAR_MAX_PAGES; page += 1) {
        const data = await query(TEAM_STATES_QUERY, { team: teamId, after });
        const team = object(data.team);
        if (!team || str(team.id) !== teamId)
          throw new BindSourceError(
            "sources.linear.teamIds",
            `Linear team "${teamId}" is not visible to the read token in sources.linear.tokenFile; check sources.linear.teamIds.`,
          );
        const { nodes, nextCursor } = strictConnection(
          object(team.states),
          `workflow states for team "${teamId}"`,
        );
        for (const raw of nodes) {
          const s = object(raw);
          const id = str(s?.id);
          const name = str(s?.name);
          const type = str(s?.type);
          if (!id || !name || !type)
            throw new BindSourceError(
              "sources.linear",
              `Linear returned a malformed workflow state entry for team "${teamId}".`,
            );
          states.push({ id, name, type });
        }
        after = nextCursor;
        if (after === null) break;
      }
      if (after !== null)
        throw new BindSourceError(
          "sources.linear",
          `Linear returned more than ${LINEAR_MAX_PAGES} pages of workflow states for team "${teamId}"; refusing partial state verification.`,
        );
      return states;
    },

    async readUser(userId) {
      const data = await query(USER_QUERY, { id: userId });
      const user = object(data.user);
      const id = str(user?.id);
      return id ? { id, displayName: str(user?.displayName) || id } : null;
    },

    readTeamIssues(teamId) {
      return readIssuePages(async (after) => {
        const data = await query(TEAM_ISSUES_QUERY, {
          team: teamId,
          after,
          orderBy: "updatedAt",
        });
        const team = object(data.team);
        if (!team || str(team.id) !== teamId)
          throw new BindSourceError(
            "sources.linear.teamIds",
            `Linear team "${teamId}" is not visible to the read token in sources.linear.tokenFile.`,
          );
        return object(team.issues);
      });
    },

    readLabeledIssues(label) {
      const filter = { labels: { some: { name: { eq: label } } } };
      return readIssuePages(async (after) => {
        const data = await query(LABELED_ISSUES_QUERY, {
          filter,
          after,
          orderBy: "updatedAt",
        });
        return object(data.issues);
      });
    },
  };
}
