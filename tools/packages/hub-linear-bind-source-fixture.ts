// Scope: stand-in Linear GraphQL server (validated against Linear's published
// schema) and stand-in GitHub binding registry loopback server for installed
// `bind-source` tests, including mid-flight SIGKILL hooks around `updateRefs`.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unmanagedRecordText } from "../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import type { TeamRepositories } from "../../packages/hub/src/intake/index.ts";
import { isRecord } from "../../plugin/shared/guards.ts";
import { buildPackage } from "./build-package.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { PRELOAD } from "./hub-sources-fixture.ts";
import {
  attested,
  githubRegistry,
  LOCATION,
  seed,
} from "./source-bindings/github-registry.ts";
import {
  readDocument,
  type Schema,
} from "./source-bindings/graphql-document.ts";

export const ROOT = join(import.meta.dir, "../..");
export const INSTANCE = "hub-linear-bind-test";
export const ORG_ID = LOCATION.trackerInstanceIds[0] ?? "tracker-1";
export const OTHER_ORG_ID = "org-other-999";
export const TEAM_ENG_ID = "11111111-1111-4111-8111-111111111111";
export const TEAM_ENG_KEY = "ENG";
export const TEAM_OPS_ID = "22222222-2222-4222-8222-222222222222";
export const TEAM_OPS_KEY = "OPS";
export const REPO_ID = "1001";
export const REPO_NAME = `${LOCATION.owner}/sample`;
export const OTHER_REPO_ID = "1002";
export const OTHER_REPO_NAME = `${LOCATION.owner}/other`;
export const SECOND_OWNER = "second-owner";
export const SECOND_OWNER_ID = "9002";
export const SECOND_OWNER_REPO_ID = "2001";
export const SECOND_OWNER_REPO_NAME = `${SECOND_OWNER}/app`;
export const SECOND_OWNER_LOCATION = {
  forgeId: LOCATION.forgeId,
  owner: SECOND_OWNER,
  ownerId: SECOND_OWNER_ID,
  repository: LOCATION.repository,
  branch: LOCATION.branch,
  trackerInstanceIds: [] as string[],
  provenance: "operator-config" as const,
};

export const LINEAR_READ_KEY = "lin_api_read_secret_never_print_123";
export const LINEAR_OAUTH_KEY = "lin_oauth_read_secret_never_print_456";
export const LINEAR_WRITE_KEY = "lin_api_write_secret_never_touch_789";
export const VIEWER = { id: "user-hub-viewer", displayName: "Hub Bot" };
export const OTHER_USER = { id: "user-alice", displayName: "Alice" };

const scalar = { type: null };
const pageInfo = { type: "PageInfo" };

/** Subset of Linear's published GraphQL schema (`linear/linear` SDK SDL) used by `bind-source`. */
const LINEAR_SCHEMA: Schema = {
  Query: {
    organization: { type: "Organization" },
    viewer: { type: "User" },
    teams: {
      type: "TeamConnection",
      args: { first: "Int", after: "String", includeArchived: "Boolean" },
    },
    team: { type: "Team", args: { id: "String" } },
    user: { type: "User", args: { id: "String" } },
    issues: {
      type: "IssueConnection",
      args: {
        first: "Int",
        after: "String",
        orderBy: "PaginationOrderBy",
        filter: "IssueFilter",
      },
    },
  },
  Organization: { id: scalar, name: scalar },
  User: { id: scalar, displayName: scalar },
  PageInfo: { hasNextPage: scalar, endCursor: scalar },
  TeamConnection: { nodes: { type: "Team" }, pageInfo },
  Team: {
    id: scalar,
    key: scalar,
    name: scalar,
    archivedAt: scalar,
    states: {
      type: "WorkflowStateConnection",
      args: { first: "Int", after: "String" },
    },
    issues: {
      type: "IssueConnection",
      args: {
        first: "Int",
        after: "String",
        orderBy: "PaginationOrderBy",
      },
    },
  },
  WorkflowStateConnection: { nodes: { type: "WorkflowState" }, pageInfo },
  WorkflowState: { id: scalar, name: scalar, type: scalar },
  IssueConnection: { nodes: { type: "Issue" }, pageInfo },
  Issue: {
    id: scalar,
    identifier: scalar,
    title: scalar,
    priority: scalar,
    trashed: scalar,
    updatedAt: scalar,
    completedAt: scalar,
    canceledAt: scalar,
    team: { type: "Team" },
    state: { type: "WorkflowState" },
    assignee: { type: "User" },
    labels: { type: "IssueLabelConnection", args: { first: "Int" } },
    inverseRelations: {
      type: "IssueRelationConnection",
      args: { first: "Int" },
    },
  },
  IssueLabelConnection: { nodes: { type: "IssueLabel" }, pageInfo },
  IssueLabel: { name: scalar },
  IssueRelationConnection: { nodes: { type: "IssueRelation" }, pageInfo },
  IssueRelation: { type: scalar, issue: { type: "Issue" } },
};

export interface FakeLinearState {
  readonly id: string;
  readonly name: string;
  readonly type:
    | "triage"
    | "backlog"
    | "unstarted"
    | "started"
    | "completed"
    | "canceled"
    | "duplicate";
}

export interface FakeLinearTeam {
  readonly id: string;
  key: string;
  name: string;
  archivedAt?: string | null;
  states: FakeLinearState[];
}

export interface FakeLinearIssue {
  readonly id: string;
  readonly teamId: string;
  readonly identifier: string;
  readonly title: string;
  readonly trashed?: boolean;
  readonly state: FakeLinearState;
  readonly assignee: {
    readonly id: string;
    readonly displayName: string;
  } | null;
  readonly labels: readonly string[];
  readonly inverseRelations?: readonly {
    readonly type: string;
    readonly issue: {
      readonly id: string;
      readonly identifier: string;
      readonly teamId?: string;
      readonly trashed?: boolean;
      readonly state: { readonly type: FakeLinearState["type"] };
    };
  }[];
}

export const DEFAULT_TEAM_STATES: readonly FakeLinearState[] = [
  { id: "st-backlog", name: "Backlog", type: "backlog" },
  { id: "st-todo", name: "Todo", type: "unstarted" },
  { id: "st-progress", name: "In Progress", type: "started" },
  { id: "st-review", name: "In Review", type: "started" },
  { id: "st-done", name: "Done", type: "completed" },
  { id: "st-canceled", name: "Canceled", type: "canceled" },
];

export interface StandInWorld {
  readonly url: string;
  readonly registry: ReturnType<typeof githubRegistry>;
  readonly secondRegistry: ReturnType<typeof githubRegistry>;
  readonly githubAuthLog: { readonly owner: string; readonly auth: string }[];
  onLinearOperation:
    | ((
        operation: string,
        variables: Record<string, unknown>,
      ) => Response | undefined)
    | undefined;
  readonly linear: {
    organization: { id: string; name: string };
    viewer: { id: string; displayName: string };
    expectedAuth: string;
    teams: FakeLinearTeam[];
    users: Map<string, { id: string; displayName: string }>;
    issues: FakeLinearIssue[];
    mutations: number;
    defects: string[];
    requests: string[];
  };
  /** Optional hook run before a GitHub `updateRefs` mutation executes; return true to abort before GitHub applies it. */
  onBeforeUpdateRefs:
    | (() => Promise<boolean | undefined> | boolean | undefined)
    | undefined;
  /** Optional hook run right after a GitHub `updateRefs` mutation succeeds, before answering. */
  onAfterUpdateRefs: (() => void) | undefined;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Validate `IssueFilter` matches Linear's `IssueLabelCollectionFilter` (`labels.some.name.eq`). */
function labelFilterOf(filter: unknown, defects: string[]): string | undefined {
  if (filter === undefined) return undefined;
  if (!isRecord(filter) || !isRecord(filter.labels)) {
    defects.push("IssueFilter must filter on labels.some.name.eq");
    return undefined;
  }
  const some = filter.labels.some;
  if (
    !isRecord(some) ||
    !isRecord(some.name) ||
    typeof some.name.eq !== "string"
  ) {
    defects.push(
      "IssueFilter.labels must use IssueLabelCollectionFilter { some: { name: { eq } } }",
    );
    return undefined;
  }
  return some.name.eq;
}

export function startStandInWorld(options?: {
  readonly ownerTokens?: Readonly<Record<string, readonly string[]>>;
  readonly emptyTracker?: boolean;
}): StandInWorld {
  const registry = githubRegistry();
  const trackerRecords = options?.emptyTracker
    ? {}
    : Object.fromEntries(
        [TEAM_ENG_ID, TEAM_OPS_ID].map((id) => [
          `trackers/${createHash("sha256").update(`${ORG_ID}\n${id}`).digest("hex")}.json`,
          unmanagedRecordText(),
        ]),
      );
  seed(registry.repository, [
    {
      "README.md": "Source bindings.\n",
      ...trackerRecords,
      [`repos/${REPO_ID}.json`]: unmanagedRecordText(),
      [`repos/${OTHER_REPO_ID}.json`]: unmanagedRecordText(),
    },
  ]);
  const secondRegistry = githubRegistry({ location: SECOND_OWNER_LOCATION });
  seed(secondRegistry.repository, [
    {
      "README.md": "Second owner bindings.\n",
      [`repos/${SECOND_OWNER_REPO_ID}.json`]: unmanagedRecordText(),
    },
  ]);
  const githubAuthLog: { owner: string; auth: string }[] = [];

  const linear: StandInWorld["linear"] = {
    organization: { id: ORG_ID, name: "Example Org" },
    viewer: VIEWER,
    expectedAuth: LINEAR_READ_KEY,
    teams: [
      {
        id: TEAM_ENG_ID,
        key: TEAM_ENG_KEY,
        name: "Engineering",
        states: [...DEFAULT_TEAM_STATES],
      },
      {
        id: TEAM_OPS_ID,
        key: TEAM_OPS_KEY,
        name: "Operations",
        states: [...DEFAULT_TEAM_STATES],
      },
    ],
    users: new Map([
      [VIEWER.id, VIEWER],
      [OTHER_USER.id, OTHER_USER],
    ]),
    issues: [],
    mutations: 0,
    defects: [],
    requests: [],
  };

  let onBeforeUpdateRefs: StandInWorld["onBeforeUpdateRefs"];
  let onAfterUpdateRefs: StandInWorld["onAfterUpdateRefs"];
  let onLinearOperation: StandInWorld["onLinearOperation"];

  function issueNode(issue: FakeLinearIssue) {
    const team = linear.teams.find((t) => t.id === issue.teamId) ?? {
      id: issue.teamId,
      key: "UNK",
      name: "Unknown",
      archivedAt: null,
    };
    return {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      priority: 0,
      trashed: issue.trashed ?? false,
      updatedAt: "2026-12-20T12:00:00.000Z",
      completedAt:
        issue.state.type === "completed" ? "2026-12-20T12:00:00.000Z" : null,
      canceledAt:
        issue.state.type === "canceled" || issue.state.type === "duplicate"
          ? "2026-12-20T12:00:00.000Z"
          : null,
      team: {
        id: team.id,
        key: team.key,
        name: team.name,
        archivedAt: team.archivedAt ?? null,
      },
      state: issue.state,
      assignee: issue.assignee,
      labels: {
        nodes: issue.labels.map((name) => ({ name })),
        pageInfo: { hasNextPage: false, endCursor: null },
      },
      inverseRelations: {
        nodes: (issue.inverseRelations ?? []).map((rel) => ({
          type: rel.type,
          issue: {
            id: rel.issue.id,
            identifier: rel.issue.identifier,
            trashed: rel.issue.trashed ?? false,
            team: { id: rel.issue.teamId ?? issue.teamId },
            state: { type: rel.issue.state.type },
          },
        })),
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    };
  }

  function paginate<T>(items: readonly T[], after: unknown, size = 25) {
    const start =
      typeof after === "string" && /^p:(\d+)$/.test(after)
        ? Number(after.slice(2))
        : 0;
    const slice = items.slice(start, start + size);
    const next = start + slice.length;
    const hasNextPage = next < items.length;
    return {
      nodes: slice,
      pageInfo: {
        hasNextPage,
        endCursor: hasNextPage ? `p:${next}` : null,
      },
    };
  }

  function answerTeamStates(variables: Record<string, unknown>): Response {
    const team = linear.teams.find((t) => t.id === variables.team);
    return Response.json({
      data: {
        organization: { id: linear.organization.id },
        team: team
          ? {
              id: team.id,
              key: team.key,
              name: team.name,
              states: paginate(team.states, variables.after, 100),
            }
          : null,
      },
    });
  }

  function answerTeamIssues(variables: Record<string, unknown>): Response {
    if (variables.orderBy !== "updatedAt" && variables.orderBy !== "createdAt")
      linear.defects.push(
        `Invalid PaginationOrderBy: ${String(variables.orderBy)}`,
      );
    const team = linear.teams.find((t) => t.id === variables.team);
    const teamIssues = linear.issues
      .filter((i) => i.teamId === variables.team)
      .map(issueNode);
    return Response.json({
      data: {
        organization: { id: linear.organization.id },
        team: team
          ? {
              id: team.id,
              key: team.key,
              name: team.name,
              issues: paginate(teamIssues, variables.after, 25),
            }
          : null,
      },
    });
  }

  function answerLabeledIssues(variables: Record<string, unknown>): Response {
    if (variables.orderBy !== "updatedAt" && variables.orderBy !== "createdAt")
      linear.defects.push(
        `Invalid PaginationOrderBy: ${String(variables.orderBy)}`,
      );
    const label = labelFilterOf(variables.filter, linear.defects);
    const matching = linear.issues
      .filter((i) => label !== undefined && i.labels.includes(label))
      .map(issueNode);
    return Response.json({
      data: {
        organization: { id: linear.organization.id },
        issues: paginate(matching, variables.after, 25),
      },
    });
  }

  function answerLinearOperation(
    operation: string,
    variables: Record<string, unknown>,
  ): Response {
    if (operation === "JigLinearWorkspace") {
      const includeArchived = variables.includeArchived === true;
      const visible = linear.teams.filter(
        (t) => includeArchived || !t.archivedAt,
      );
      return Response.json({
        data: {
          organization: linear.organization,
          viewer: linear.viewer,
          teams: paginate(
            visible.map(({ id, key, name, archivedAt }) => ({
              id,
              key,
              name,
              archivedAt: archivedAt ?? null,
            })),
            variables.after,
            2,
          ),
        },
      });
    }
    if (operation === "JigLinearTeamStates") return answerTeamStates(variables);
    if (operation === "JigLinearUser") {
      const id = String(variables.id ?? "");
      return Response.json({
        data: {
          organization: { id: linear.organization.id },
          user: linear.users.get(id) ?? null,
        },
      });
    }
    if (operation === "JigLinearCheckTeamIssues")
      return answerTeamIssues(variables);
    if (operation === "JigLinearCheckLabeledIssues")
      return answerLabeledIssues(variables);
    linear.defects.push(`Unknown Linear operation: ${operation}`);
    return Response.json(
      { errors: [{ message: "Unknown operation" }] },
      { status: 400 },
    );
  }

  async function handleLinear(request: Request): Promise<Response> {
    const auth = request.headers.get("authorization") ?? "";
    if (auth !== linear.expectedAuth)
      return Response.json(
        { errors: [{ message: "Authentication required" }] },
        { status: 401 },
      );
    const body = (await request.json()) as {
      query?: unknown;
      variables?: Record<string, unknown>;
    };
    const query = String(body.query ?? "");
    const variables = body.variables ?? {};
    if (query.trimStart().startsWith("mutation")) {
      linear.mutations += 1;
      linear.defects.push("bind-source must never send Linear mutations");
      return Response.json(
        { errors: [{ message: "Mutations forbidden" }] },
        { status: 403 },
      );
    }
    let operation = "";
    try {
      operation = readDocument(query, LINEAR_SCHEMA, variables).name;
    } catch (error) {
      linear.defects.push(
        error instanceof Error ? error.message : String(error),
      );
      return Response.json(
        { errors: [{ message: "Schema validation failed" }] },
        { status: 400 },
      );
    }
    linear.requests.push(operation);
    const custom = onLinearOperation?.(operation, variables);
    if (custom) return custom;
    return answerLinearOperation(operation, variables);
  }

  function targetRegistryForGitHub(
    path: string,
    rawBody: string | undefined,
  ): {
    readonly owner: string;
    readonly reg: ReturnType<typeof githubRegistry>;
  } {
    if (
      path.startsWith(`repos/${SECOND_OWNER}/`) ||
      path.startsWith(`orgs/${SECOND_OWNER}/`)
    )
      return { owner: SECOND_OWNER, reg: secondRegistry };
    if (path === "graphql" && rawBody) {
      try {
        const parsed: unknown = JSON.parse(rawBody);
        const vars =
          isRecord(parsed) && isRecord(parsed.variables)
            ? parsed.variables
            : undefined;
        if (vars?.owner === SECOND_OWNER)
          return { owner: SECOND_OWNER, reg: secondRegistry };
      } catch {
        // Fall through to primary registry.
      }
    }
    return { owner: LOCATION.owner, reg: registry };
  }

  function targetRegistryForToken(token: string) {
    const owner = Object.entries(options?.ownerTokens ?? {}).find(
      ([, tokens]) => tokens.includes(token),
    )?.[0];
    if (owner === undefined) return undefined;
    return { owner, reg: owner === SECOND_OWNER ? secondRegistry : registry };
  }

  function githubRequest(request: Request, path: string, rawBody?: string) {
    const auth = request.headers.get("authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "");
    const { owner, reg } =
      targetRegistryForToken(token) ?? targetRegistryForGitHub(path, rawBody);
    githubAuthLog.push({ owner, auth });
    const allowed = options?.ownerTokens?.[owner];
    if (allowed !== undefined && !allowed.includes(token))
      return Response.json(
        { message: "Bad credentials for owner" },
        { status: 401 },
      );
    const headers = new Headers(request.headers);
    if (options?.ownerTokens) {
      const mapped = token.includes("write") ? "writer" : "reader";
      headers.set("authorization", `Bearer ${mapped}`);
    }
    return { reg, headers };
  }

  async function handleGitHub(
    request: Request,
    path: string,
    search: string,
  ): Promise<Response> {
    const rawBody =
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : await request.text();
    const authenticated = githubRequest(request, path, rawBody);
    if (authenticated instanceof Response) return authenticated;
    const { reg, headers } = authenticated;
    const isUpdateRefs =
      path === "graphql" && rawBody?.includes("updateRefs") === true;
    if (isUpdateRefs && (await onBeforeUpdateRefs?.()) === true)
      return new Response("connection reset", { status: 503 });
    const forwarded = await reg.fake.fetch(
      `https://api.github.com/${path}${search}`,
      {
        method: request.method,
        headers,
        ...(rawBody === undefined ? {} : { body: rawBody }),
      },
    );
    if (isUpdateRefs && forwarded.ok) await onAfterUpdateRefs?.();
    return forwarded;
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const [, host = "", ...rest] = pathname.split("/");
      if (host === "api.linear.app") return handleLinear(request);
      if (host === "api.github.com")
        return handleGitHub(request, rest.join("/"), search);
      return new Response("not found", { status: 404 });
    },
  });

  return {
    url: server.url.origin,
    registry,
    secondRegistry,
    githubAuthLog,
    linear,
    get onBeforeUpdateRefs() {
      return onBeforeUpdateRefs;
    },
    set onBeforeUpdateRefs(fn) {
      onBeforeUpdateRefs = fn;
    },
    get onAfterUpdateRefs() {
      return onAfterUpdateRefs;
    },
    set onAfterUpdateRefs(fn) {
      onAfterUpdateRefs = fn;
    },
    get onLinearOperation() {
      return onLinearOperation;
    },
    set onLinearOperation(fn) {
      onLinearOperation = fn;
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true);
    },
  };
}

export async function buildInstalledHub() {
  const dir = mkdtempSync(join(tmpdir(), "jig-bind-source-hub-"));
  await prepareProtocol();
  await buildPackage(ROOT, "packages/hub", join(dir, "hub"));
  return {
    dir,
    main: join(dir, "hub", "main.js"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export interface TestWorkspaceFiles {
  readonly dir: string;
  readonly hubConfig: string;
  readonly publisherConfig: string;
  readonly linearReadTokenFile: string;
  readonly registryReadTokenFile: string;
  readonly registryWriteTokenFile: string;
  cleanup(): void;
}

interface WorkspaceOverrides {
  instanceId?: string;
  organizationId?: string;
  teamIds?: readonly string[];
  pickupLabel?: string | null;
  teamRepositories?: Record<string, TeamRepositories> | null;
  linearToken?: string;
  linearTokenMode?: number;
  registryWriteToken?: string;
  publisherTeam?: Record<string, unknown> | null;
  publisherRepos?: readonly string[];
  publisherWriteTokenPath?: string;
  trackerInstanceIds?: readonly string[];
  multiOwner?: {
    readonly ownerAToken: string;
    readonly ownerBToken: string;
  };
}

function buildLinearSourceConfig(
  linearReadTokenFile: string,
  orgId: string,
  overrides: WorkspaceOverrides,
) {
  const teamIds = overrides.teamIds ?? [TEAM_ENG_ID];
  const pickupLabel =
    overrides.pickupLabel === null
      ? undefined
      : (overrides.pickupLabel ?? "ready-for-hub");
  const teamRepositories =
    overrides.teamRepositories === null
      ? undefined
      : (overrides.teamRepositories ?? { [TEAM_ENG_ID]: REPO_ID });
  return {
    tokenFile: linearReadTokenFile,
    callsPerHour: 500,
    organizationId: orgId,
    teamIds,
    ...(pickupLabel === undefined ? {} : { pickupLabel }),
    ...(teamRepositories === undefined ? {} : { teamRepositories }),
  };
}

function buildPublisherConfig(
  dir: string,
  orgId: string,
  githubReadTokenFile: string,
  overrides: WorkspaceOverrides,
) {
  const publisherTeam =
    overrides.publisherTeam === null
      ? undefined
      : (overrides.publisherTeam ?? {
          repository: REPO_NAME,
          claim: { state: "In Progress", assignee: "viewer" },
          settleState: "Done",
        });
  return {
    repositories: overrides.publisherRepos ?? [REPO_NAME],
    tokenFile: githubReadTokenFile,
    committer: { name: "Jig", email: "jig@example.test" },
    linear: {
      [orgId]: {
        // Intentionally non-existent by default to prove bind-source never reads the write key!
        tokenFile:
          overrides.publisherWriteTokenPath ??
          join(dir, "missing-linear-write.token"),
        teams: publisherTeam ? { [TEAM_ENG_ID]: publisherTeam } : {},
      },
    },
  };
}

export function writeTestWorkspace(
  world: StandInWorld,
  overrides: WorkspaceOverrides = {},
): TestWorkspaceFiles {
  const dir = mkdtempSync(join(tmpdir(), "jig-bind-source-cfg-"));
  const writeSecret = (name: string, value: string, mode = 0o600) => {
    const file = join(dir, name);
    writeFileSync(file, `${value}\n`, { mode });
    return file;
  };
  const linearReadTokenFile = writeSecret(
    "linear-read.token",
    overrides.linearToken ?? LINEAR_READ_KEY,
    overrides.linearTokenMode ?? 0o600,
  );
  const registryReadTokenFile = writeSecret("registry-read.token", "reader");
  const registryWriteTokenFile = writeSecret(
    "registry-write.token",
    overrides.registryWriteToken ?? "writer",
  );
  const githubReadTokenFile = writeSecret("github-read.token", "reader");
  const signingKeyFile = writeSecret("signing.key", "unused-by-bind-source");
  const webhookSecret = writeSecret("gh-webhook", "example-webhook-secret-001");

  const { provenance: _, ...location } = LOCATION;
  const { provenance: _2, ...secondLocation } = SECOND_OWNER_LOCATION;
  const orgId = overrides.organizationId ?? ORG_ID;
  const multiOwner = overrides.multiOwner;
  const ownerATokenFile = multiOwner
    ? writeSecret("owner-a.token", multiOwner.ownerAToken)
    : undefined;
  const ownerBTokenFile = multiOwner
    ? writeSecret("owner-b.token", multiOwner.ownerBToken)
    : undefined;
  const hubConfig = join(dir, "hub.json");
  writeFileSync(
    hubConfig,
    JSON.stringify({
      instanceId: overrides.instanceId ?? INSTANCE,
      generation: 1,
      databasePath: join(dir, "hub.sqlite"),
      relayPath: join(dir, "relay"),
      signingKeyFile,
      recoveryLogPath: join(dir, "recovery-log.sqlite"),
      expectedManifestDigest: "a".repeat(64),
      expectedPackageDigest: "b".repeat(64),
      compatiblePackageDigests: ["c".repeat(64)],
      expectedRelayDigest: "d".repeat(64),
      authMode: "hub",
      dashboardOrigin: "http://127.0.0.1:8083",
      listeners: {
        webhooks: { hostname: "127.0.0.1", port: 8080 },
        host: { hostname: "127.0.0.1", port: 8081 },
        feed: { hostname: "127.0.0.1", port: 8082 },
        auth: { hostname: "127.0.0.1", port: 8083 },
      },
      shutdownMs: 5000,
      sources: {
        registries: [
          {
            ...location,
            repositoryId: String(world.registry.repository.id),
            trackerInstanceIds: overrides.trackerInstanceIds ?? [orgId],
            rulesetAttestations: attested(world.registry),
          },
          ...(multiOwner
            ? [
                {
                  ...secondLocation,
                  repositoryId: String(world.secondRegistry.repository.id),
                  trackerInstanceIds: [],
                  rulesetAttestations: attested(world.secondRegistry),
                },
              ]
            : []),
        ],
        ...(multiOwner ? {} : { registryTokenFile: registryReadTokenFile }),
        github: {
          webhookSecretFiles: [webhookSecret],
          ...(multiOwner
            ? {
                owners: [
                  { ownerId: LOCATION.ownerId, tokenFile: ownerATokenFile },
                  { ownerId: SECOND_OWNER_ID, tokenFile: ownerBTokenFile },
                ],
              }
            : { tokenFile: githubReadTokenFile }),
          callsPerHour: 1000,
          repositories: [
            {
              owner: LOCATION.owner,
              ownerId: LOCATION.ownerId,
              name: "sample",
              repositoryId: REPO_ID,
            },
            {
              owner: LOCATION.owner,
              ownerId: LOCATION.ownerId,
              name: "other",
              repositoryId: OTHER_REPO_ID,
            },
            ...(multiOwner
              ? [
                  {
                    owner: SECOND_OWNER,
                    ownerId: SECOND_OWNER_ID,
                    name: "app",
                    repositoryId: SECOND_OWNER_REPO_ID,
                  },
                ]
              : []),
          ],
        },
        linear: buildLinearSourceConfig(linearReadTokenFile, orgId, overrides),
      },
    }),
  );

  const publisherConfig = join(dir, "publisher.json");
  writeFileSync(
    publisherConfig,
    JSON.stringify(
      buildPublisherConfig(dir, orgId, githubReadTokenFile, overrides),
    ),
  );

  return {
    dir,
    hubConfig,
    publisherConfig,
    linearReadTokenFile,
    registryReadTokenFile,
    registryWriteTokenFile,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export async function runBindSourceCli(
  main: string,
  worldUrl: string,
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--no-install",
      `--preload=${PRELOAD}`,
      main,
      "bind-source",
      ...args,
    ],
    {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/tmp",
        USER: process.env.USER ?? "operator",
        JIG_TEST_SOURCES_URL: worldUrl,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

export function spawnBindSourceCli(
  main: string,
  worldUrl: string,
  args: readonly string[],
) {
  return Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--no-install",
      `--preload=${PRELOAD}`,
      main,
      "bind-source",
      ...args,
    ],
    {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "/tmp",
        USER: process.env.USER ?? "operator",
        JIG_TEST_SOURCES_URL: worldUrl,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}
