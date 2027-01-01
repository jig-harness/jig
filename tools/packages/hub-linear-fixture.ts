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
import type {
  IntakeDefect,
  LabelledRepositories,
} from "../../packages/hub/src/intake/index.ts";
import { object } from "../../packages/hub/src/server/wire.ts";
import type { CredentialChange } from "../../packages/hub/src/program/credential-refusals.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import {
  jiraSubjects,
  readSources,
  readSourceSecrets,
} from "../../packages/hub/src/program/sources-config.ts";
import {
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { memoryScratchRoot } from "../design/memory-scratch.ts";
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
export const OTHER_REPO_ID = "1002";
export const OTHER_REPO = "example-owner/other";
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

type OverrideLinear = (
  request: LinearRequest,
  answer: () => Response,
) => Response | undefined | Promise<Response | undefined>;

export interface LinearRequest {
  readonly authorization: string | null;
  readonly operation: string;
  readonly variables: Record<string, unknown>;
}

/** The stand-in's interpretation of the listing filters sent to Linear. */
export function linearListingFilter(
  operation: string,
  variables: Record<string, unknown>,
) {
  type Issue = Pick<StandInIssue, "trashed" | "updatedAt" | "state" | "labels">;
  const filter = object(variables.filter);
  if (operation === "JigLinearChangedIssues") {
    const updated = object(filter?.updatedAt);
    if (typeof updated?.gte !== "string" || typeof updated?.lte !== "string")
      return undefined;
    const since = Temporal.Instant.from(updated.gte).epochMilliseconds;
    const through = Temporal.Instant.from(updated.lte).epochMilliseconds;
    return (issue: Issue) => {
      const updatedMs = Temporal.Instant.from(
        issue.updatedAt,
      ).epochMilliseconds;
      return !issue.trashed && updatedMs >= since && updatedMs <= through;
    };
  }
  const label = object(object(object(filter?.labels)?.some)?.name)?.eq;
  if (operation === "JigLinearMarkedIssues" && typeof label !== "string")
    return undefined;
  return (issue: Issue) =>
    !issue.trashed &&
    !CLOSED_TYPES.has(issue.state.type) &&
    (typeof label !== "string" || issue.labels.includes(label));
}

function openIssuesReply(
  issues: ReadonlyMap<string, StandInIssue>,
  variables: Record<string, unknown>,
  pageSize: number,
  operation: string,
  newestFirst: boolean,
): Response {
  if (variables.team !== TEAM)
    return Response.json({
      data: { organization: { id: WORKSPACE }, team: null },
    });
  const matches = linearListingFilter(operation, variables);
  if (!matches)
    return Response.json({ errors: [{ message: "Invalid issue filter" }] });
  const eligible = [...issues.values()]
    .filter(matches)
    .sort(
      (a, b) =>
        (newestFirst ? b.updatedAt.localeCompare(a.updatedAt) : 0) ||
        a.id.localeCompare(b.id),
    );
  const start =
    typeof variables.cursor === "string"
      ? Number(variables.cursor.replace(/^page-/, ""))
      : 0;
  const slice = eligible.slice(start, start + pageSize);
  const hasNextPage = start + pageSize < eligible.length;
  const endCursor = hasNextPage ? `page-${start + pageSize}` : null;
  return Response.json({
    data: {
      organization: { id: WORKSPACE },
      team: {
        id: TEAM,
        issues: {
          nodes: slice.map((issue) => issueNode(issue, 8)),
          pageInfo: { hasNextPage, endCursor },
        },
      },
    },
  });
}

function allIssuesReply(
  issues: ReadonlyMap<string, StandInIssue>,
  variables: Record<string, unknown>,
): Response {
  const all = [...issues.values()].filter((issue) => !issue.trashed);
  const start =
    typeof variables.cursor === "string" ? Number(variables.cursor) : 0;
  const end = start + 100;
  const hasNextPage = end < all.length;
  return Response.json({
    data: {
      organization: { id: WORKSPACE },
      team: {
        id: TEAM,
        issues: {
          nodes: all.slice(start, end).map((issue) => ({
            id: issue.id,
            trashed: issue.trashed ?? false,
          })),
          pageInfo: {
            hasNextPage,
            endCursor: hasNextPage ? String(end) : null,
          },
        },
      },
    },
  });
}

function issueNode(found: StandInIssue, limit: number) {
  return {
    id: found.id,
    team: { id: TEAM },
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
      nodes: found.labels.slice(0, limit).map((name) => ({ name })),
      pageInfo: { hasNextPage: found.labels.length > limit },
    },
    inverseRelations: {
      nodes: found.blockedBy.slice(0, limit).map((b) => ({
        type: "blocks",
        issue: {
          id: b.id,
          identifier: b.identifier,
          team: { id: b.teamId ?? TEAM },
        },
      })),
      pageInfo: { hasNextPage: found.blockedBy.length > limit },
    },
    attachments: { nodes: [], pageInfo: { hasNextPage: false } },
  };
}

function issueReply(
  issues: ReadonlyMap<string, StandInIssue>,
  variables: Record<string, unknown>,
): Response {
  const found = issues.get(String(variables.issue ?? ""));
  const node = found ? issueNode(found, 64) : null;
  return Response.json({
    data: {
      organization: { id: WORKSPACE },
      team: { id: TEAM, issues: { nodes: node ? [node] : [] } },
      issues: { nodes: node ? [{ id: found?.id, team: { id: TEAM } }] : [] },
    },
  });
}

const LISTING_OPERATIONS = {
  JigLinearOpenIssues: "openIssue",
  JigLinearMarkedIssues: "marked",
  JigLinearChangedIssues: "changed",
  JigLinearIssues: "inventory",
} as const;

/**
 * Whether a reply is a successful GraphQL answer: data and no errors, and for
 * a listing also its issues connection (the Hub refuses a listing reply
 * without one and lists again, so it is no page).
 */
async function carriesData(reply: Response, operation: string) {
  if (!reply.ok) return false;
  const body: unknown = await reply
    .clone()
    .json()
    .catch(() => undefined);
  if (
    typeof body !== "object" ||
    body === null ||
    !("data" in body) ||
    body.data === null ||
    "errors" in body
  )
    return false;
  if (!(operation in LISTING_OPERATIONS)) return true;
  const { team } = body.data as {
    team?: { issues?: { nodes?: unknown } } | null;
  };
  return Array.isArray(team?.issues?.nodes);
}

/** Count listing requests per operation. */
function listingCounts(records: readonly LinearRequest[]) {
  const counts = { openIssue: 0, marked: 0, changed: 0, inventory: 0 };
  for (const { operation } of records) {
    const key =
      LISTING_OPERATIONS[operation as keyof typeof LISTING_OPERATIONS];
    if (key) counts[key] += 1;
  }
  return counts;
}

/** A real loopback HTTP stand-in for Linear's GraphQL API. */
export function startStandInLinear(
  options: {
    pageSize?: number;
    expectedAuth?: () => string;
    override?: OverrideLinear | undefined;
  } = {},
) {
  const issues = new Map<string, StandInIssue>();
  const requests: LinearRequest[] = [];
  const answered: LinearRequest[] = [];
  const pageSize = options.pageSize ?? 50;
  let expectedAuth = options.expectedAuth ?? (() => LINEAR_PERSONAL_KEY);

  function answerOperation(
    operation: string,
    variables: Record<string, unknown>,
    query: string,
  ): Response {
    if (operation === "JigProbe")
      return Response.json({ data: { organization: { id: WORKSPACE } } });
    if (
      [
        "JigLinearOpenIssues",
        "JigLinearMarkedIssues",
        "JigLinearChangedIssues",
      ].includes(operation)
    )
      return openIssuesReply(
        issues,
        variables,
        pageSize,
        operation,
        query.includes("orderBy: updatedAt"),
      );
    if (operation === "JigLinearIssues")
      return allIssuesReply(issues, variables);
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

      const answer = () => answerOperation(operation, variables, query);
      const reply = (await options.override?.(recorded, answer)) ?? answer();
      if (await carriesData(reply, operation)) answered.push(recorded);
      return reply;
    },
  });

  return {
    url: server.url.href,
    issues,
    /** Every request received, in order, including refused and failed ones. */
    requests,
    /** The requests answered with data and no GraphQL errors. */
    answered,
    setExpectedAuth(fn: () => string) {
      expectedAuth = fn;
    },
    async [Symbol.asyncDispose]() {
      await server.stop(true);
    },
  };
}

const TEAM_SUBJECT: SourceSubject = {
  kind: "tracker",
  trackerInstanceId: WORKSPACE,
  trackerNamespace: TEAM,
};

/** Bind the second repository, and confirm `confirmed` for the team. */
async function bindLabelled(
  bindings: ReturnType<typeof createSourceBindings>,
  confirmed: readonly string[],
) {
  const { forgeId, ownerId } = LOCATION;
  const [first, ...others] = confirmed.map((repoId) => ({
    forgeId,
    ownerId,
    repoId,
  }));
  if (!first) throw new HubFixtureError("a bound team has a repository");
  const bound = [
    await bindings.activate(
      { kind: "repository", forgeId, ownerId, repoId: OTHER_REPO_ID },
      { instanceId: INSTANCE, unresolvedSends: 0 },
    ),
    await bindings.transfer(TEAM_SUBJECT, {
      fromInstanceId: INSTANCE,
      toInstanceId: INSTANCE,
      expectedGeneration: 1,
      drained: true,
      unresolvedSends: 0,
      trackerBinding: {
        targetRepository: first,
        ...(others.length > 0 ? { moreRepositories: others } : {}),
        namespaceKey: "ENG",
        namespaceName: "Engineering",
      },
    }),
  ];
  for (const answer of bound)
    if (isRefusal(answer)) throw new HubFixtureError(answer.reason);
}

/** What the Hub is set up with: one repository, or two for a labelled team. */
const repositoriesOf = (isLabelled: boolean) =>
  [
    { repositoryId: REPO_ID, repoId: REPO },
    { repositoryId: OTHER_REPO_ID, repoId: OTHER_REPO },
  ].slice(0, isLabelled ? 2 : 1);

/** The stand-in GitHub knows one repository. A query about the second gets the
 * same answers under the second one's name and ID. */
async function answerForOther(response: Response): Promise<Response> {
  const text = (await response.text())
    .replaceAll(REPO, OTHER_REPO)
    .replaceAll(`"databaseId":${REPO_ID}`, `"databaseId":${OTHER_REPO_ID}`);
  return new Response(text, response);
}

export async function openLinearHub(
  options: {
    callsPerHour?: number;
    githubCallsPerHour?: number;
    linearWebhooks?: boolean;
    pageSize?: number;
    githubPickupLabel?: string;
    linearPickupLabel?: string;
    overrideLinear?: OverrideLinear;
    bindTeam?: boolean;
    /** The team goes to several repositories by label. The Hub then reads a
     * second one, and a person confirmed those of `confirmed` for the team. */
    labelled?: {
      readonly mapping: LabelledRepositories;
      readonly confirmed: readonly string[];
    };
    /** Another source beside GitHub and Linear: its part of the settings, and
     * the stand-in that answers for its host. */
    beside?: {
      readonly host: string;
      readonly url: string;
      readonly sources: (cwd: string) => Readonly<Record<string, unknown>>;
    };
  } = {},
) {
  const linearServer = startStandInLinear({
    pageSize: options.pageSize ?? 2,
    override: options.overrideLinear,
  });
  const { labelled } = options;
  const served = repositoriesOf(labelled !== undefined);
  const apis = await openSources(INSTANCE, undefined, {
    unmanaged: served.slice(1).map(({ repositoryId }) => repositoryId),
  });
  const bindings = createSourceBindings({
    store: apis.registry.store({ as: "admin" }),
    location: LOCATION,
    nowMs: apis.registry.clock.nowMs,
  });
  if (labelled) await bindLabelled(bindings, labelled.confirmed);
  if (options.bindTeam === false) {
    const moved = await bindings.transfer(TEAM_SUBJECT, {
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
    ...options.beside?.sources(cwd),
    github: {
      ...rawSources.github,
      repositories: rawSources.github.repositories.flatMap((first) =>
        served.map(({ repositoryId, repoId }) => ({
          ...first,
          name: repoId.slice(repoId.indexOf("/") + 1),
          repositoryId,
        })),
      ),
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
      teamRepositories: { [TEAM]: labelled?.mapping ?? REPO_ID },
    },
  });
  const secrets = readSourceSecrets(parsed);
  // The Hub flushes each commit to disk, about three for each listed issue.
  // Nothing here loses power, so its files are kept in memory where the
  // machine has it, and a slow disk does not slow these tests.
  const scratch = enrollmentScratch({ parent: memoryScratchRoot() });
  const hub = await openHub(scratch, INSTANCE, {
    repositories: served,
    ...jiraSubjects(parsed),
  });
  const clock = createScriptedClock({ wallMs: scratch.clock.now() });
  const defects: IntakeDefect[] = [];
  const credentials: CredentialChange[] = [];

  let inFlight = 0;
  let requestsDone = 0;
  // Storing what a request brought goes on after it, a slice at a time, so a
  // decision of the Hub counts as activity as well.
  let decisions = 0;
  hub.hub.onDecision(() => {
    decisions += 1;
  });
  const activity = () => requestsDone + decisions;
  // Fake time must not run on while the Hub waits for its real disk.
  const isBusy = () => inFlight > 0 || hub.hub.isWriting();
  const routedFetch = async (url: string, init: RequestInit) => {
    inFlight += 1;
    try {
      const { host, pathname, search } = new URL(url);
      if (host === "api.linear.app") {
        return await fetch(new URL(pathname + search, linearServer.url), init);
      }
      if (host === options.beside?.host)
        return await fetch(
          new URL(pathname + search, options.beside.url),
          init,
        );
      const answer = await fetch(
        new URL(
          `/${host}${pathname}${search}`,
          apis.start.env.JIG_TEST_SOURCES_URL,
        ),
        init,
      );
      return host === "api.github.com" &&
        /"name":"other"/.test(String(init.body))
        ? await answerForOther(answer)
        : answer;
    } finally {
      inFlight -= 1;
      requestsDone += 1;
    }
  };

  // The wall-clock work of `pass`: fake-clock steps, waits for the network to
  // settle, and the 10 ms ticks those waits slept.
  const work = { steps: 0, settles: 0, ticks: 0 };
  const deadlinePassed = (elapsed: number) =>
    new HubFixtureError(
      `wall-clock deadline passed after ${elapsed}ms of fake time; work=${JSON.stringify(work)}; listing=${JSON.stringify(listingProgress())}`,
    );
  // A settle can last its 1,500 ticks and more on a slow host, so a wall-clock
  // deadline is checked on every tick, not only between fake-clock steps.
  async function waitForNetworkQuiet(
    deadline: { untilMs?: number | undefined; elapsed: number },
    idleTicks = 15,
    maxTicks = 1_500,
  ) {
    work.settles += 1;
    let seen = activity();
    let quietTicks = 0;
    for (let tick = 0; tick < maxTicks; tick += 1) {
      await Bun.sleep(10);
      work.ticks += 1;
      if (
        deadline.untilMs !== undefined &&
        performance.now() > deadline.untilMs
      )
        throw deadlinePassed(deadline.elapsed);
      if (isBusy() || activity() !== seen) {
        seen = activity();
        quietTicks = 0;
      } else {
        quietTicks += 1;
        if (quietTicks >= idleTicks) return;
      }
    }
  }

  const connectIntake = () =>
    connectSources({
      config: parsed,
      secrets,
      instanceId: INSTANCE,
      storage: hub.hub,
      clock,
      fetch: routedFetch,
      onDefect: (defect) => defects.push(defect),
      onCredential: (change) => credentials.push(change),
    });
  const intake = connectIntake();

  const host = openHost(scratch, hub);
  await host.join({
    ...request,
    scope: { ...SCOPE, repositories: served.map(({ repoId }) => repoId) },
  });
  for (const { repositoryId } of served)
    await hub.hub.addPartition(repoPartition("github.com", repositoryId));
  await hub.hub.addPartition(trackerPartition("github.com"));
  await hub.hub.addPartition(LINEAR_PARTITION);

  const feed = feedOf(host, hub, scratch);

  /**
   * How far the Linear listing got, for a deadline that expires: requests
   * sent and pages answered per listing operation, the cursor of the last
   * answered open-issue page, and the positions the Hub saved. A saved cursor
   * of null is reported as is: it ends a listing and also restarts one.
   */
  function listingProgress() {
    const lastOpen = linearServer.answered.findLast(
      ({ operation }) => operation === "JigLinearOpenIssues",
    );
    const { backfill, changes } = hub.hub.linearListingProgress(
      LINEAR_PARTITION,
      TEAM,
    );
    return {
      requests: listingCounts(linearServer.requests),
      pages: listingCounts(linearServer.answered),
      lastOpenCursor:
        typeof lastOpen?.variables.cursor === "string"
          ? lastOpen.variables.cursor
          : null,
      savedBackfill: backfill
        ? {
            cursor: backfill.cursor,
            since: backfill.since,
            presentIds: backfill.presentIds.length,
          }
        : null,
      savedChanges: changes
        ? {
            cursor: changes.cursor,
            sinceMs: changes.sinceMs,
            throughMs: changes.throughMs,
          }
        : null,
    };
  }

  async function close() {
    await linearServer[Symbol.asyncDispose]();
    await apis[Symbol.asyncDispose]();
    await hub[Symbol.asyncDispose]();
    scratch[Symbol.dispose]();
    rmSync(cwd, { recursive: true, force: true });
  }

  return {
    linearServer,
    apis,
    hub,
    host,
    scratch,
    clock,
    defects,
    credentials,
    intake,
    connectIntake,
    parsed,
    feed,
    tokenFile: rawSources.linear.tokenFile,
    /** The requests that have no answer yet. */
    inFlight: () => inFlight,
    /** The wall-clock work every `pass` so far has done. */
    work: () => ({ ...work }),
    /**
     * Step the fake clock a second at a time until `check` holds, for at most
     * `limitMs` of fake time and, when `untilMs` is given, until that
     * `performance.now()` instant of wall time. Either deadline throws with
     * how far the Linear listing got.
     */
    async pass(
      check: () => boolean,
      limitMs = 60_000,
      { untilMs }: { untilMs?: number } = {},
    ) {
      await waitForNetworkQuiet({ untilMs, elapsed: 0 });
      for (let elapsed = 0; elapsed < limitMs; elapsed += 1_000) {
        if (check()) return elapsed;
        if (untilMs !== undefined && performance.now() > untilMs)
          throw deadlinePassed(elapsed);
        const before = activity();
        work.steps += 1;
        await clock.advance(1_000);
        await Bun.sleep(0);
        if (isBusy() || activity() !== before) {
          await waitForNetworkQuiet({ untilMs, elapsed: elapsed + 1_000 });
        }
      }
      if (check()) return limitMs;
      throw new HubFixtureError(
        `condition not met after ${limitMs}ms; defects=${JSON.stringify(defects)}; listing=${JSON.stringify(listingProgress())}`,
      );
    },
    close,
    [Symbol.asyncDispose]: close,
  };
}
