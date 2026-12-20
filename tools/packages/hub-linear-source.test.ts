// Scope: read-only Linear source beside GitHub over a real loopback stand-in
// Linear GraphQL server, real SQLite recovered storage, governed transport,
// scheduled cursor-paged listing, complexity rate-limit holds, and pickup offers.
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { isRefusal } from "../../packages/hub/src/core/source-bindings/refusals.ts";
import { createSourceBindings } from "../../packages/hub/src/core/source-bindings/service.ts";
import type { SourceSubject } from "../../packages/hub/src/core/source-bindings/subjects.ts";
import {
  createIssueLister,
  createLinearReader,
  issueTarget,
  type IntakeDefect,
} from "../../packages/hub/src/intake/index.ts";
import {
  createPickups,
  startPickups,
} from "../../packages/hub/src/program/pickups.ts";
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
import { openSources, sourcesConfig, until } from "./hub-sources-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { LOCATION } from "./source-bindings/github-registry.ts";

const INSTANCE = "test-hub";
const REPO_ID = "1001";
const REPO = "example-owner/sample";
const WORKSPACE = LOCATION.trackerInstanceIds[0] ?? "org-1";
const TEAM = "team-1";
const LINEAR_PARTITION = trackerPartition(WORKSPACE);
const LINEAR_PERSONAL_KEY = "lin_api_test_secret_personal_key_001";
const LINEAR_OAUTH_TOKEN = "lin_oauth_test_secret_app_token_002";
const PICKUP_LABEL = "ready-for-hub";
const EARLY = "2026-12-16T10:00:00.000Z";
const LATE = "2026-12-16T11:00:00.000Z";
const CLOSED_TYPES = new Set(["completed", "canceled", "duplicate"]);

interface StandInIssue {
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

function makeIssue(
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

interface LinearRequest {
  readonly authorization: string | null;
  readonly operation: string;
  readonly variables: Record<string, unknown>;
}

/** A real loopback HTTP stand-in for Linear's GraphQL API. */
function startStandInLinear(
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
    if (operation === "JigLinearOpenIssues") {
      if (variables.team !== TEAM)
        return Response.json({
          data: { organization: { id: WORKSPACE }, team: null },
        });
      const open = [...issues.values()]
        .filter(
          (issue) => !issue.trashed && !CLOSED_TYPES.has(issue.state.type),
        )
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
    if (operation === "JigLinearIssues") {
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
    if (operation === "JigLinearIssue") {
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
          issues: {
            nodes: node ? [{ id: found?.id, team: { id: TEAM } }] : [],
          },
        },
      });
    }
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

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("Linear source configuration", () => {
  test("accepts polling-only Linear source without webhookSecretFiles and with pickupLabel + teamRepositories", () => {
    const cwd = mkdtempSync(join(tmpdir(), "jig-linear-cfg-"));
    directories.push(cwd);
    const base = sourcesConfig(cwd);
    const { webhookSecretFiles: _omitted, ...linearWithoutWebhooks } =
      base.linear;
    writeFileSync(base.linear.tokenFile, `${LINEAR_PERSONAL_KEY}\n`, {
      mode: 0o600,
    });
    const parsed = readSources({
      ...base,
      linear: {
        ...linearWithoutWebhooks,
        pickupLabel: PICKUP_LABEL,
        teamRepositories: { [TEAM]: REPO_ID },
      },
    });
    expect(parsed.linear).toMatchObject({
      webhookSecretFiles: [],
      pickupLabel: PICKUP_LABEL,
      teamRepositories: { [TEAM]: REPO_ID },
      callsPerHour: 500,
    });
    const secrets = readSourceSecrets(parsed);
    expect(secrets.linear).toEqual([]);
  });

  test("refuses invalid Linear pickupLabel, teamRepositories, or empty webhookSecretFiles", () => {
    const cwd = mkdtempSync(join(tmpdir(), "jig-linear-cfg-bad-"));
    directories.push(cwd);
    const base = sourcesConfig(cwd);
    for (const linear of [
      { ...base.linear, webhookSecretFiles: [] },
      {
        ...base.linear,
        pickupLabel: "jig:hold",
        teamRepositories: { [TEAM]: REPO_ID },
      },
      {
        ...base.linear,
        pickupLabel: " bad",
        teamRepositories: { [TEAM]: REPO_ID },
      },
      { ...base.linear, pickupLabel: PICKUP_LABEL },
      { ...base.linear, teamRepositories: {} },
      { ...base.linear, teamRepositories: { "other-team": REPO_ID } },
      { ...base.linear, teamRepositories: { [TEAM]: "9999" } },
      { ...base.linear, callsPerHour: 0 },
    ]) {
      expect(() => readSources({ ...base, linear })).toThrow();
    }
    expect(() =>
      readSources({
        ...base,
        github: undefined,
        linear: { ...base.linear, teamRepositories: { [TEAM]: REPO_ID } },
      }),
    ).toThrow();
  });
});

async function openLinearHub(
  options: {
    callsPerHour?: number;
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
  directories.push(cwd);
  const rawSources = sourcesConfig(cwd, apis.registry);
  writeFileSync(rawSources.linear.tokenFile, `${LINEAR_PERSONAL_KEY}\n`, {
    mode: 0o600,
  });
  const { webhookSecretFiles: _omit, ...linearNoHooks } = rawSources.linear;
  const parsed = readSources({
    ...rawSources,
    github: {
      ...rawSources.github,
      ...(options.githubPickupLabel
        ? { pickupLabel: options.githubPickupLabel }
        : {}),
    },
    linear: {
      ...linearNoHooks,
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

  const routedFetch = (url: string, init: RequestInit) => {
    const { host, pathname, search } = new URL(url);
    if (host === "api.linear.app") {
      return fetch(new URL(pathname + search, linearServer.url), init);
    }
    return fetch(
      new URL(
        `/${host}${pathname}${search}`,
        apis.start.env.JIG_TEST_SOURCES_URL,
      ),
      init,
    );
  };

  const intake = connectSources({
    config: parsed,
    secrets,
    instanceId: INSTANCE,
    storage,
    clock,
    fetch: routedFetch,
    onDefect: (defect) => defects.push(defect),
  });

  // Enroll one dispatcher host with scope for REPO.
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
    scratch,
    clock,
    defects,
    intake,
    parsed,
    feed,
    tokenFile: rawSources.linear.tokenFile,
    async pass(check: () => boolean, limitMs = 60_000) {
      for (let elapsed = 0; elapsed < limitMs; elapsed += 1_000) {
        if (check()) return elapsed;
        await clock.advance(1_000);
        await Bun.sleep(5);
      }
      throw new HubFixtureError(
        `condition not met after ${limitMs}ms; defects=${JSON.stringify(defects)}`,
      );
    },
    async [Symbol.asyncDispose]() {
      await linearServer[Symbol.asyncDispose]();
      await apis[Symbol.asyncDispose]();
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

describe("stand-in Linear GraphQL server: listing, auth, paging, budget, complexity rate-limit", () => {
  test("cursor-pages team open issues, supports personal key & OAuth bearer without logging, detects updates and closures", async () => {
    await using env = await openLinearHub({ pageSize: 2 });
    const { linearServer, intake, hub, defects, tokenFile } = env;
    linearServer.issues.set(
      "iss-1",
      makeIssue("iss-1", {
        priority: 1,
        state: { name: "Triage", type: "triage" },
      }),
    );
    linearServer.issues.set(
      "iss-2",
      makeIssue("iss-2", {
        priority: 3,
        state: { name: "Backlog", type: "backlog" },
      }),
    );
    linearServer.issues.set(
      "iss-3",
      makeIssue("iss-3", {
        priority: 0,
        state: { name: "In Progress", type: "started" },
      }),
    );
    linearServer.issues.set(
      "iss-closed",
      makeIssue("iss-closed", {
        state: { name: "Done", type: "completed" },
        completedAt: EARLY,
      }),
    );
    linearServer.issues.set(
      "iss-trashed",
      makeIssue("iss-trashed", { trashed: true }),
    );

    await using _running = intake.start();
    // Wait for initial schedule listing across 2 pages (2 + 1 open issues) to read all 3 open issues.
    await until(
      "all 3 open Linear issues read",
      () =>
        ["iss-1", "iss-2", "iss-3"].every(
          (id) =>
            hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, id)) !==
            undefined,
        ),
      15_000,
    );

    // Personal API key was sent bare (no Bearer prefix).
    const openCalls = linearServer.requests.filter(
      (r) => r.operation === "JigLinearOpenIssues",
    );
    expect(openCalls.length).toBeGreaterThanOrEqual(2);
    expect(openCalls[0]?.authorization).toBe(LINEAR_PERSONAL_KEY);
    expect(openCalls[0]?.variables).toEqual({ team: TEAM, cursor: null });
    expect(openCalls[1]?.variables).toEqual({ team: TEAM, cursor: "page-2" });

    // Open states and priorities mapped; closed & trashed not listed.
    const item1 = hub.hub.sourceItem(
      LINEAR_PARTITION,
      issueTarget(TEAM, "iss-1"),
    );
    const item2 = hub.hub.sourceItem(
      LINEAR_PARTITION,
      issueTarget(TEAM, "iss-2"),
    );
    const item3 = hub.hub.sourceItem(
      LINEAR_PARTITION,
      issueTarget(TEAM, "iss-3"),
    );
    expect(item1).toMatchObject({
      repositoryId: REPO_ID,
      issueKey: "ENG-1",
      workflow: "backlogged",
      closedAtMs: null,
      priority: 1,
      labels: [PICKUP_LABEL],
    });
    expect(item2).toMatchObject({ workflow: "backlogged", priority: 3 });
    expect(item3).toMatchObject({ workflow: "in-progress", priority: null });
    expect(item3?.presence.priority).toBe("null");
    expect(
      hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, "iss-closed")),
    ).toBeUndefined();
    expect(
      hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, "iss-trashed")),
    ).toBeUndefined();

    // Rotate to OAuth app token in the token file without restarting: sent as Bearer.
    writeFileSync(tokenFile, `${LINEAR_OAUTH_TOKEN}\n`, { mode: 0o600 });
    linearServer.setExpectedAuth(() => `Bearer ${LINEAR_OAUTH_TOKEN}`);
    // Close iss-2 and update iss-1 so next scheduled listing detects both.
    linearServer.issues.set(
      "iss-2",
      makeIssue("iss-2", {
        state: { name: "Done", type: "completed" },
        completedAt: LATE,
        updatedAt: LATE,
      }),
    );
    linearServer.issues.set(
      "iss-1",
      makeIssue("iss-1", {
        priority: 1,
        title: "Updated title",
        updatedAt: LATE,
      }),
    );
    await env.pass(
      () =>
        hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, "iss-2"))
          ?.workflow === "done" &&
        hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, "iss-1"))
          ?.title === "Updated title",
      360_000,
    );
    expect(
      linearServer.requests.some(
        (r) => r.authorization === `Bearer ${LINEAR_OAUTH_TOKEN}`,
      ),
    ).toBe(true);
    // Neither credential ever leaks into defects.
    expect(JSON.stringify(defects)).not.toContain(LINEAR_PERSONAL_KEY);
    expect(JSON.stringify(defects)).not.toContain(LINEAR_OAUTH_TOKEN);
  });

  test("enforces callsPerHour budget and never leaks rejected credentials", async () => {
    await using env = await openLinearHub({ callsPerHour: 2, pageSize: 1 });
    const { linearServer, intake, hub, defects } = env;
    linearServer.issues.set("iss-1", makeIssue("iss-1"));
    linearServer.issues.set("iss-2", makeIssue("iss-2"));
    linearServer.issues.set("iss-3", makeIssue("iss-3"));

    await using _running = intake.start();
    // Wait until budget of 2 calls is spent: 2 open-issue pages hit the stand-in,
    // third page and item reads are refused locally before leaving the Hub.
    await until(
      "two Linear requests sent",
      () => linearServer.requests.length >= 2,
      10_000,
    );
    await Bun.sleep(100);
    expect(linearServer.requests.length).toBe(2);
    expect(
      hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, "iss-1")),
    ).toBeUndefined();
    expect(JSON.stringify(defects)).not.toContain(LINEAR_PERSONAL_KEY);
  });

  test("stops listing pass on Linear complexity rate-limit headers and holds until complexity reset", async () => {
    let resetAtMs = 0;
    await using env = await openLinearHub({
      pageSize: 1,
      overrideLinear(req) {
        if (
          req.operation === "JigLinearOpenIssues" &&
          req.variables.cursor === "page-1"
        ) {
          return Response.json(
            {
              errors: [
                {
                  message: "Complexity rate limit exceeded",
                  extensions: { code: "RATELIMITED" },
                },
              ],
            },
            {
              status: 400,
              headers: {
                "x-complexity": "300",
                "x-ratelimit-requests-remaining": "2000",
                "x-ratelimit-requests-reset": String(resetAtMs - 60_000),
                "x-ratelimit-complexity-remaining": "40",
                "x-ratelimit-complexity-reset": String(resetAtMs),
              },
            },
          );
        }
        return undefined;
      },
    });
    const { linearServer, clock, parsed, hub } = env;
    resetAtMs = clock.wallMs() + 90_000;
    linearServer.issues.set("iss-1", makeIssue("iss-1"));
    linearServer.issues.set("iss-2", makeIssue("iss-2"));

    // Run a single listing pass directly through connectSources' governed Linear reader.
    const { governance } = await import(
      "../../packages/hub/src/program/sources.ts"
    );
    const { createGraphqlTransport } = await import(
      "../../packages/hub/src/adapters/sources/graphql-transport.ts"
    );
    const { createSourceRefresher } = await import(
      "../../packages/hub/src/intake/refresh.ts"
    );
    const governed = governance({ config: parsed, clock });
    const transport = createGraphqlTransport({
      fetch: (url, init) => {
        const { pathname, search } = new URL(url);
        return fetch(new URL(pathname + search, linearServer.url), init);
      },
      clock,
      budget: governed.budget,
      requestId: () => randomBytes(8).toString("hex"),
      source: "linear",
      key: "linear-reads",
      token: () => LINEAR_PERSONAL_KEY,
    });
    const reader = createLinearReader({
      governed,
      key: "linear-reads",
      scope: {
        check: async () => ({ kind: "served", authorityGeneration: 1 }),
      },
      transport: transport.send,
      requestId: () => randomBytes(8).toString("hex"),
      organizationId: WORKSPACE,
      teamRepositories: new Map([[TEAM, REPO_ID]]),
    });
    const refresher = createSourceRefresher({
      storage: hub.hub,
      readers: [reader],
      nowMs: clock.wallMs,
      onDefect: () => undefined,
    });
    const lister = createIssueLister({
      sourceInstanceId: WORKSPACE,
      storage: hub.hub,
      reader,
      refresher,
      nowMs: clock.wallMs,
      onDefect: () => undefined,
    });

    const result = await lister.list(TEAM, new AbortController().signal);
    expect(result.holdUntilAtMs).toBe(resetAtMs);
    // Page 2 returned complexity RATELIMITED, so listing stopped and did not assume iss-2 is closed.
    expect(
      linearServer.requests.filter(
        (r) => r.operation === "JigLinearOpenIssues",
      ),
    ).toHaveLength(2);
  });
});

describe("Linear pickup offer rules (same rules as GitHub)", () => {
  test("offers open Linear issues with pickupLabel in priority order, honours jig:hold, blockers, closed states, and Work visibility", async () => {
    await using env = await openLinearHub({
      linearPickupLabel: PICKUP_LABEL,
      pageSize: 50,
    });
    const { linearServer, intake, hub, clock, feed } = env;
    linearServer.issues.set(
      "iss-low",
      makeIssue("iss-low", { priority: 4, labels: [PICKUP_LABEL] }),
    );
    linearServer.issues.set(
      "iss-urgent",
      makeIssue("iss-urgent", { priority: 1, labels: [PICKUP_LABEL] }),
    );
    linearServer.issues.set(
      "iss-unlabelled",
      makeIssue("iss-unlabelled", { priority: 1, labels: ["other"] }),
    );
    linearServer.issues.set(
      "iss-held",
      makeIssue("iss-held", {
        priority: 1,
        labels: [PICKUP_LABEL, "jig:hold"],
      }),
    );
    linearServer.issues.set(
      "iss-blocker",
      makeIssue("iss-blocker", {
        priority: 2,
        labels: [],
        state: { name: "In Progress", type: "started" },
      }),
    );
    linearServer.issues.set(
      "iss-blocked",
      makeIssue("iss-blocked", {
        priority: 2,
        labels: [PICKUP_LABEL],
        blockedBy: [{ id: "iss-blocker", identifier: "ENG-99" }],
      }),
    );
    linearServer.issues.set(
      "iss-unknown-state",
      makeIssue("iss-unknown-state", {
        priority: 1,
        labels: [PICKUP_LABEL],
        state: { name: "Parked", type: "parked" },
      }),
    );

    await using _running = intake.start();
    await until(
      "all Linear issues listed and read",
      () =>
        [
          "iss-low",
          "iss-urgent",
          "iss-unlabelled",
          "iss-held",
          "iss-blocker",
          "iss-blocked",
          "iss-unknown-state",
        ].every(
          (id) =>
            hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, id)) !==
            undefined,
        ),
      15_000,
    );

    // Work list shows the Linear issues under the mapped repository.
    const work = hub.hub.openWorkItems([REPO_ID], 50);
    expect(work.items.map((item) => item.workId)).toContain(
      `issue:${WORKSPACE}:${TEAM}:iss-urgent`,
    );

    const { issues: issueSource } = intake;
    if (!issueSource) throw new HubFixtureError("expected intake.issues");
    const pickups = createPickups({
      storage: hub.hub,
      clock: {
        wallMs: clock.wallMs,
        sleep: async () => {
          await Bun.sleep(1);
          return "elapsed" as const;
        },
      },
      random: randomBytes,
      source: issueSource,
      inTurn: (run) => run(),
    });
    await pickups.evaluate(new AbortController().signal);

    // Host feed receives urgent ahead of low; held, unlabelled, blocked, and unknown-state are not offered.
    const batch = await feed.poll(null);
    const offeredIds = batch.events.map((e) =>
      "workId" in e.payload ? e.payload.workId : "",
    );
    expect(offeredIds).toEqual([
      `issue:${WORKSPACE}:${TEAM}:iss-urgent`,
      `issue:${WORKSPACE}:${TEAM}:iss-low`,
    ]);

    // Move the Linear blocker to Done (completed); re-read via next listing and re-evaluate -> iss-blocked is now offered!
    linearServer.issues.set(
      "iss-blocker",
      makeIssue("iss-blocker", {
        labels: [],
        state: { name: "Done", type: "completed" },
        completedAt: LATE,
        updatedAt: LATE,
      }),
    );
    await env.pass(
      () =>
        hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, "iss-blocker"))
          ?.workflow === "done",
      360_000,
    );
    await pickups.evaluate(new AbortController().signal);

    const after = await feed.poll(null);
    const afterIds = after.events.map((e) =>
      "workId" in e.payload ? e.payload.workId : "",
    );
    expect(afterIds).toEqual([
      `issue:${WORKSPACE}:${TEAM}:iss-urgent`,
      `issue:${WORKSPACE}:${TEAM}:iss-low`,
      `issue:${WORKSPACE}:${TEAM}:iss-blocked`,
    ]);
  });

  test("startPickups runs when only sources.linear.pickupLabel is set, and holds an unbound Linear team as not-enrolled", async () => {
    await using env = await openLinearHub({
      linearPickupLabel: PICKUP_LABEL,
      bindTeam: false,
    });
    const { intake, hub, clock } = env;
    // Record a Linear issue directly via storage so we can evaluate even though the team is unbound.
    await hub.hub.recordSourceObservation({
      kind: "tracker",
      trust: "trusted",
      coverage: "complete",
      observation: {
        sourceInstanceId: WORKSPACE,
        namespace: TEAM,
        itemId: "iss-unbound",
        issueKey: "ENG-7",
        title: "Unbound team issue",
        state: "Todo",
        workflowState: "queued",
        closedAtMs: null,
        priority: 1,
        issueLabels: [PICKUP_LABEL],
        blockedBy: [],
        sourceRevision: 1,
        observedAtMs: clock.wallMs(),
      },
    });
    const started = startPickups({
      storage: hub.hub,
      clock: {
        wallMs: clock.wallMs,
        sleep: async () => {
          await Bun.sleep(1);
          return "elapsed" as const;
        },
      },
      random: randomBytes,
      source: intake.issues,
      inTurn: (run) => run(),
      onDefect: () => undefined,
    });
    expect(started).toBeDefined();
    await using _started = started;
    await until(
      "unbound Linear team issue evaluated as not-enrolled",
      () => {
        const work = hub.hub.pickupWork({
          partition: LINEAR_PARTITION,
          repositoryIds: [TEAM],
          label: PICKUP_LABEL,
          workIdOf: () => `issue:${WORKSPACE}:${TEAM}:iss-unbound`,
        });
        return work.issues[0]?.record.waiting?.reasons.some(
          (r) => r.code === "not-enrolled",
        );
      },
      5_000,
    );
  });

  test("coexists with GitHub pickupLabel in one evaluation pass without dropping either source's offers", async () => {
    await using env = await openLinearHub({
      githubPickupLabel: "gh-pickup",
      linearPickupLabel: PICKUP_LABEL,
      bindTeam: false,
    });
    const { intake, hub, clock, feed, apis } = env;
    const githubPartition = trackerPartition("github.com");
    // Refresh one bound GitHub issue via the governed reader and record one unbound-team Linear issue.
    apis.open([
      {
        number: 12,
        labels: {
          nodes: [{ name: "gh-pickup" }],
          pageInfo: { hasNextPage: false },
        },
      },
    ]);
    const { issues: issueSource } = intake;
    if (!issueSource) throw new HubFixtureError("expected intake.issues");
    const refreshed = await issueSource.refresher.refresh({
      partition: githubPartition,
      target: issueTarget(REPO_ID, "12"),
    });
    expect(refreshed).toEqual({ kind: "refreshed" });
    await hub.hub.recordSourceObservation({
      kind: "tracker",
      trust: "trusted",
      coverage: "complete",
      observation: {
        sourceInstanceId: WORKSPACE,
        namespace: TEAM,
        itemId: "iss-9",
        issueKey: "ENG-9",
        title: "Linear issue on unbound team",
        state: "Todo",
        workflowState: "queued",
        closedAtMs: null,
        priority: 1,
        issueLabels: [PICKUP_LABEL],
        blockedBy: [],
        sourceRevision: 1,
        observedAtMs: clock.wallMs(),
      },
    });
    const pickups = createPickups({
      storage: hub.hub,
      clock: {
        wallMs: clock.wallMs,
        sleep: async () => {
          await Bun.sleep(1);
          return "elapsed" as const;
        },
      },
      random: randomBytes,
      source: issueSource,
      label: "gh-pickup",
      inTurn: (run) => run(),
    });
    await pickups.evaluate(new AbortController().signal);

    // The GitHub issue is still offered even though the Linear team targeting the same repo is unbound.
    const batch = await feed.poll(null);
    expect(
      batch.events.map((e) => ("workId" in e.payload ? e.payload.workId : "")),
    ).toEqual([`issue:github.com:${REPO_ID}:12`]);
    // Both sources keep their own records in work_order.
    const linearWork = hub.hub.pickupWork({
      partition: LINEAR_PARTITION,
      repositoryIds: [TEAM],
      label: PICKUP_LABEL,
      workIdOf: () => `issue:${WORKSPACE}:${TEAM}:iss-9`,
    });
    expect(linearWork.issues[0]?.record.waiting?.reasons).toEqual([
      { code: "not-enrolled" },
    ]);
    const githubWork = hub.hub.pickupWork({
      partition: githubPartition,
      repositoryIds: [REPO_ID],
      label: "gh-pickup",
      workIdOf: () => `issue:github.com:${REPO_ID}:12`,
    });
    expect(githubWork.issues[0]?.offer).toBeDefined();
  });
});
