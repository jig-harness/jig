// Scope: loopback stand-in Linear GraphQL server and in-process Hub harness for
// read-only Linear source listing, budget, complexity rate-limit, and pickup tests.
import { writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { isRefusal } from "../../packages/hub/src/core/source-bindings/refusals.ts";
import { createSourceBindings } from "../../packages/hub/src/core/source-bindings/service.ts";
import type { SourceSubject } from "../../packages/hub/src/core/source-bindings/subjects.ts";
import type { IntakeDefect } from "../../packages/hub/src/intake/index.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import {
  readSources,
  readSourceSecrets,
} from "../../packages/hub/src/program/sources-config.ts";
import {
  type RecoveredHubStorage,
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
} from "./hub-enrollment-fixture.ts";
import { feedOf, SCOPE } from "./hub-offers-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { openSources, sourcesConfig } from "./hub-sources-fixture.ts";
import { LOCATION } from "./source-bindings/github-registry.ts";

export const INSTANCE = "test-hub";
export const REPO_ID = "1001";
export const REPO = "example-owner/sample";
export const WORKSPACE = LOCATION.trackerInstanceIds[0] ?? "org-1";
export const TEAM = "team-1";
export const LINEAR_PARTITION = trackerPartition(WORKSPACE);
export const LINEAR_PERSONAL_KEY = "lin_api_test_secret_personal_key_001";
export const LINEAR_OAUTH_TOKEN = "lin_oauth_test_secret_app_token_002";
export const PICKUP_LABEL = "ready-for-hub";
export const EARLY = "2026-12-16T10:00:00.000Z";
export const LATE = "2026-12-16T11:00:00.000Z";
const CLOSED_TYPES = new Set(["completed", "canceled", "duplicate"]);

export interface StandInIssue {
  id: string;
  identifier: string;
  title: string;
  url: string;
  priority: number;
  trashed?: boolean;
  updatedAt: string;
  completedAt: string | null;
  canceledAt: string | null;
  state: { name: string; type: string };
  creator: { id: string };
  assignee: { displayName: string } | null;
  parent: { id: string } | null;
  labels: string[];
  blockedBy: { id: string; identifier: string; teamId?: string }[];
}

export function makeIssue(
  id: string,
  overrides: Partial<StandInIssue> = {},
): StandInIssue {
  const num = id.replace(/\D+/g, "") || "1";
  return {
    id,
    identifier: `ENG-${num}`,
    title: `Issue ${id}`,
    url: `https://linear.example/issue/ENG-${num}`,
    priority: 2,
    trashed: false,
    updatedAt: EARLY,
    completedAt: null,
    canceledAt: null,
    state: { name: "Todo", type: "unstarted" },
    creator: { id: "user-1" },
    assignee: null,
    parent: null,
    labels: [PICKUP_LABEL],
    blockedBy: [],
    ...overrides,
  };
}

export interface LinearRequest {
  readonly authorization: string | null;
  readonly operation: string;
  readonly variables: Record<string, unknown>;
}

function openIssuesReply(
  issues: ReadonlyMap<string, StandInIssue>,
  variables: Record<string, unknown>,
  pageSize: number,
): Response {
  if (variables.team !== TEAM)
    return Response.json({
      data: { organization: { id: WORKSPACE }, team: null },
    });
  const open = [...issues.values()]
    .filter((issue) => !issue.trashed && !CLOSED_TYPES.has(issue.state.type))
    .sort(
      (a, b) =>
        b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
    );
  const start =
    typeof variables.cursor === "string"
      ? Number(variables.cursor.replace(/^page-/, ""))
      : 0;
  const slice = open.slice(start, start + pageSize);
  const hasNextPage = start + pageSize < open.length;
  const endCursor = hasNextPage ? `page-${start + pageSize}` : null;
  return Response.json({
    data: {
      organization: { id: WORKSPACE },
      team: {
        id: TEAM,
        issues: {
          nodes: slice.map((issue) => ({
            id: issue.id,
            trashed: issue.trashed ?? false,
            updatedAt: issue.updatedAt,
            labels: {
              nodes: issue.labels.map((name) => ({ name })),
              pageInfo: { hasNextPage: false },
            },
          })),
          pageInfo: { hasNextPage, endCursor },
        },
      },
    },
  });
}

function allIssuesReply(issues: ReadonlyMap<string, StandInIssue>): Response {
  const all = [...issues.values()].filter((issue) => !issue.trashed);
  return Response.json({
    data: {
      organization: { id: WORKSPACE },
      team: {
        id: TEAM,
        issues: {
          nodes: all.map((issue) => ({
            id: issue.id,
            trashed: issue.trashed ?? false,
          })),
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  });
}

function issueReply(
  issues: ReadonlyMap<string, StandInIssue>,
  variables: Record<string, unknown>,
): Response {
  const found = issues.get(String(variables.issue ?? ""));
  const node = found
    ? {
        id: found.id,
        identifier: found.identifier,
        title: found.title,
        url: found.url,
        priority: found.priority,
        trashed: found.trashed ?? false,
        updatedAt: found.updatedAt,
        completedAt: found.completedAt,
        canceledAt: found.canceledAt,
        state: found.state,
        creator: found.creator,
        assignee: found.assignee,
        parent: found.parent,
        labels: {
          nodes: found.labels.map((name) => ({ name })),
          pageInfo: { hasNextPage: false },
        },
        inverseRelations: {
          nodes: found.blockedBy.map((b) => ({
            type: "blocks",
            issue: {
              id: b.id,
              identifier: b.identifier,
              team: { id: b.teamId ?? TEAM },
            },
          })),
          pageInfo: { hasNextPage: false },
        },
        attachments: { nodes: [], pageInfo: { hasNextPage: false } },
      }
    : null;
  return Response.json({
    data: {
      organization: { id: WORKSPACE },
      team: { id: TEAM, issues: { nodes: node ? [node] : [] } },
      issues: { nodes: node ? [{ id: found?.id, team: { id: TEAM } }] : [] },
    },
  });
}

/** A real loopback HTTP stand-in for Linear's GraphQL API. */
export function startStandInLinear(
  options: {
    pageSize?: number;
    expectedAuth?: () => string;
    override?: ((request: LinearRequest) => Response | undefined) | undefined;
  } = {},
) {
  const issues = new Map<string, StandInIssue>();
  const requests: LinearRequest[] = [];
  const pageSize = options.pageSize ?? 50;
  let expectedAuth = options.expectedAuth ?? (() => LINEAR_PERSONAL_KEY);

  function answerOperation(
    operation: string,
    variables: Record<string, unknown>,
  ): Response {
    if (operation === "JigProbe")
      return Response.json({ data: { organization: { id: WORKSPACE } } });
    if (operation === "JigLinearOpenIssues")
      return openIssuesReply(issues, variables, pageSize);
    if (operation === "JigLinearIssues") return allIssuesReply(issues);
    if (operation === "JigLinearIssue") return issueReply(issues, variables);
    return Response.json({ data: null });
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const auth = req.headers.get("authorization");
      const raw = (await req.json()) as {
        query?: unknown;
        variables?: Record<string, unknown>;
      };
      const query = String(raw.query ?? "");
      const variables = raw.variables ?? {};
      const operation = /^query (\w+)/.exec(query)?.[1] ?? "";
      const recorded: LinearRequest = {
        authorization: auth,
        operation,
        variables,
      };
      requests.push(recorded);

      const custom = options.override?.(recorded);
      if (custom) return custom;

      if (auth !== expectedAuth()) {
        return Response.json(
          {
            errors: [
              {
                message: `Unauthorized token ${auth ?? ""}`,
                extensions: { code: "AUTHENTICATION_ERROR" },
              },
            ],
          },
          { status: 400 },
        );
      }

      return answerOperation(operation, variables);
    },
  });

  return {
    url: server.url.href,
    issues,
    requests,
    setExpectedAuth(fn: () => string) {
      expectedAuth = fn;
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true);
    },
  };
}

export async function openLinearHub(
  options: {
    callsPerHour?: number;
    githubCallsPerHour?: number;
    linearWebhooks?: boolean;
    pageSize?: number;
    githubPickupLabel?: string;
    linearPickupLabel?: string;
    overrideLinear?: (request: LinearRequest) => Response | undefined;
    bindTeam?: boolean;
  } = {},
) {
  const linearServer = startStandInLinear({
    pageSize: options.pageSize ?? 2,
    override: options.overrideLinear,
  });
  const apis = await openSources(INSTANCE);
  if (options.bindTeam === false) {
    const bindings = createSourceBindings({
      store: apis.registry.store({ as: "admin" }),
      location: LOCATION,
      nowMs: apis.registry.clock.nowMs,
    });
    const subject: SourceSubject = {
      kind: "tracker",
      trackerInstanceId: WORKSPACE,
      trackerNamespace: TEAM,
    };
    const moved = await bindings.transfer(subject, {
      fromInstanceId: INSTANCE,
      toInstanceId: "other-hub",
      expectedGeneration: 1,
      drained: true,
      unresolvedSends: 0,
    });
    if (isRefusal(moved)) throw new HubFixtureError(moved.reason);
  }
  const cwd = mkdtempSync(join(tmpdir(), "jig-linear-hub-"));
  const rawSources = sourcesConfig(cwd, apis.registry);
  writeFileSync(rawSources.linear.tokenFile, `${LINEAR_PERSONAL_KEY}\n`, {
    mode: 0o600,
  });
  const { webhookSecretFiles: _omit, ...linearNoHooks } = rawSources.linear;
  const parsed = readSources({
    ...rawSources,
    github: {
      ...rawSources.github,
      ...(options.githubCallsPerHour
        ? { callsPerHour: options.githubCallsPerHour }
        : {}),
      ...(options.githubPickupLabel
        ? { pickupLabel: options.githubPickupLabel }
        : {}),
    },
    linear: {
      ...(options.linearWebhooks ? rawSources.linear : linearNoHooks),
      callsPerHour: options.callsPerHour ?? 500,
      ...(options.linearPickupLabel
        ? { pickupLabel: options.linearPickupLabel }
        : {}),
      teamRepositories: { [TEAM]: REPO_ID },
    },
  });
  const secrets = readSourceSecrets(parsed);
  const scratch = enrollmentScratch();
  const hub = await openHub(scratch, INSTANCE, {
    repositories: [{ repositoryId: REPO_ID, repoId: REPO }],
  });
  const clock = createScriptedClock({ wallMs: scratch.clock.now() });
  const defects: IntakeDefect[] = [];
  const storage = hub.hub as unknown as RecoveredHubStorage;

  let inFlight = 0;
  let requestsDone = 0;
  const routedFetch = async (url: string, init: RequestInit) => {
    inFlight += 1;
    try {
      const { host, pathname, search } = new URL(url);
      if (host === "api.linear.app") {
        return await fetch(new URL(pathname + search, linearServer.url), init);
      }
      return await fetch(
        new URL(
          `/${host}${pathname}${search}`,
          apis.start.env.JIG_TEST_SOURCES_URL,
        ),
        init,
      );
    } finally {
      inFlight -= 1;
      requestsDone += 1;
    }
  };

  async function waitForNetworkQuiet(idleTicks = 15, maxTicks = 1_500) {
    let seen = requestsDone;
    let quietTicks = 0;
    for (let tick = 0; tick < maxTicks; tick += 1) {
      await Bun.sleep(10);
      if (inFlight > 0 || requestsDone !== seen) {
        seen = requestsDone;
        quietTicks = 0;
      } else {
        quietTicks += 1;
        if (quietTicks >= idleTicks) return;
      }
    }
  }

  const intake = connectSources({
    config: parsed,
    secrets,
    instanceId: INSTANCE,
    storage,
    clock,
    fetch: routedFetch,
    onDefect: (defect) => defects.push(defect),
  });

  const host = openHost(scratch, hub);
  await host.join({ ...request, scope: SCOPE });
  await hub.hub.addPartition(repoPartition("github.com", REPO_ID));
  await hub.hub.addPartition(trackerPartition("github.com"));
  await hub.hub.addPartition(LINEAR_PARTITION);

  const feed = feedOf(host, hub, scratch);

  return {
    linearServer,
    apis,
    hub,
    host,
    scratch,
    clock,
    defects,
    intake,
    parsed,
    feed,
    tokenFile: rawSources.linear.tokenFile,
    async pass(check: () => boolean, limitMs = 60_000) {
      await waitForNetworkQuiet();
      for (let elapsed = 0; elapsed < limitMs; elapsed += 1_000) {
        if (check()) return elapsed;
        const before = requestsDone;
        await clock.advance(1_000);
        await Bun.sleep(0);
        if (inFlight > 0 || requestsDone !== before) {
          await waitForNetworkQuiet();
        }
      }
      if (check()) return limitMs;
      throw new HubFixtureError(
        `condition not met after ${limitMs}ms; defects=${JSON.stringify(defects)}`,
      );
    },
    async [Symbol.asyncDispose]() {
      await linearServer[Symbol.asyncDispose]();
      await apis[Symbol.asyncDispose]();
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}
