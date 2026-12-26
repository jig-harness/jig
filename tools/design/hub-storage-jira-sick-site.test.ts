// Scope: one sick Jira issue versus a whole-site outage or rate limit across
// SQLite and PostgreSQL — complete answer matrix for
// {200, 401, 403, 403-rate-limit, 404, 429 with/without Retry-After,
//  429 with past HTTP-date / past ISO reset, 500, timeout, connection-refused,
//  bad-body-json, bad-body-shape} x (issue read, site check) x (poll, start +
// 3 start checks after), plus Jira-off Linear-only parity with main.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fetch } from "../../packages/hub/src/adapters/sources/http.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { KEYS } from "../../packages/hub/src/program/source-breakers.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import {
  jiraInstanceId,
  readSourceSecrets,
  readSources,
  type SourcesConfig,
} from "../../packages/hub/src/program/sources-config.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { jiraConfig, PROJECT_ID } from "../packages/hub-jira-fixture.ts";
import {
  LINEAR_PARTITION,
  REPO,
  REPO_ID,
  TEAM,
  WORKSPACE,
} from "../packages/hub-linear-fixture.ts";
import { withoutRegistry } from "../packages/hub-sources-fixture.ts";
import { startOutbound } from "./hub-storage-outbound-fixture.ts";
import { initial, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

type AnswerMode =
  | "200"
  | "401"
  | "403"
  | "403-rate-limit"
  | "404"
  | "429-retry-after"
  | "429-no-retry-after"
  | "429-past-http-date"
  | "429-past-iso-reset"
  | "500"
  | "timeout"
  | "connection-refused"
  | "bad-body-json"
  | "bad-body-shape";

type PathMode = "poll" | "start";

const NOW_MS = 1_760_000_000_000;
const CALLS_PER_HOUR = 200;
const SHARED_CALLS_PER_HOUR = 10_000;
const SICK_ID = "20001";
const HEALTHY_ID = "20002";

const ALL_ANSWERS: readonly AnswerMode[] = [
  "200",
  "401",
  "403",
  "403-rate-limit",
  "404",
  "429-retry-after",
  "429-no-retry-after",
  "429-past-http-date",
  "429-past-iso-reset",
  "500",
  "timeout",
  "connection-refused",
  "bad-body-json",
  "bad-body-shape",
];

const NON_200_ANSWERS: readonly AnswerMode[] = ALL_ANSWERS.filter(
  (mode) => mode !== "200",
);

const isQuotaMode = (mode: AnswerMode) =>
  mode === "403-rate-limit" ||
  mode === "429-retry-after" ||
  mode === "429-no-retry-after" ||
  mode === "429-past-http-date" ||
  mode === "429-past-iso-reset";

const isOutageMode = (mode: AnswerMode) =>
  mode === "500" || mode === "timeout" || mode === "connection-refused";

const isAccessCheckOnPoll = (mode: AnswerMode) =>
  mode === "401" || mode === "403" || mode === "404";

function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function jiraIssueResponse(id: string, key: string) {
  return json({
    id,
    key,
    fields: {
      summary: `Issue ${key}`,
      status: { name: "Todo", statusCategory: { key: "new" } },
      assignee: null,
      labels: ["jig"],
      updated: "2026-10-08T00:00:00.000Z",
      project: { id: PROJECT_ID, key: "PROJ" },
      issuelinks: [],
      priority: { id: "3", name: "Medium" },
    },
  });
}

function linearReadyResponse() {
  return json({
    data: {
      organization: { id: WORKSPACE },
      issue: {
        id: "lin-1",
        team: { id: TEAM },
        state: { type: "unstarted" },
        assignee: null,
      },
    },
  });
}

function buildConfig(
  dir: string,
  withJira: boolean,
  callsPerHour = CALLS_PER_HOUR,
): SourcesConfig {
  const raw = withoutRegistry(dir);
  const base = {
    ...raw,
    linear: { ...raw.linear, teamRepositories: { [TEAM]: REPO_ID } },
  };
  if (!withJira) return readSources(base);
  const tokenFile = join(dir, "jira-token.txt");
  writeFileSync(tokenFile, "example-jira-token-001\n2099-01-01T00:00:00Z\n", {
    mode: 0o600,
  });
  return readSources({
    ...base,
    jira: jiraConfig(tokenFile, { callsPerHour }),
  });
}

async function seedJiraInventory(
  hub: Awaited<ReturnType<typeof startOutbound>>["hub"],
  jiraPartition: string,
  scanBoundaryId: string,
  nowMs: number,
) {
  const scope = { kind: "issues" as const, namespace: PROJECT_ID };
  const started = await hub.startInventoryScan({
    partition: jiraPartition,
    scope,
    scanBoundaryId,
    grantRevision: 1,
    nowMs: nowMs - 60_000,
  });
  expect(started.ok).toBe(true);
  const finished = await hub.recordInventoryPage({
    partition: jiraPartition,
    scanBoundaryId,
    grantRevision: 1,
    pageSeq: 1,
    totalPages: 1,
    complete: true,
    presentIds: [SICK_ID, HEALTHY_ID],
    nowMs: nowMs - 59_000,
  });
  expect(finished.ok).toBe(true);
}

async function openConnected(
  f: ReturnType<typeof recoveryFixture>,
  clock: ReturnType<typeof createScriptedClock>,
  config: SourcesConfig,
  customFetch: Fetch,
) {
  const process = await startOutbound(f, clock);
  const { hub } = process;
  await hub.addPartition(LINEAR_PARTITION);
  const jiraPartition = config.jira
    ? trackerPartition(jiraInstanceId(config.jira))
    : undefined;
  if (jiraPartition) await hub.addPartition(jiraPartition);
  const intake = connectSources({
    config,
    secrets: readSourceSecrets(config),
    instanceId: initial.instanceId,
    storage: hub,
    clock,
    fetch: customFetch,
    onDefect: () => undefined,
  });
  await intake.bindings.bind(TEAM, "operator", REPO);
  if (config.jira && jiraPartition) {
    await intake.bindings.bind(PROJECT_ID, "operator", REPO);
    await seedJiraInventory(hub, jiraPartition, "seed-scan", NOW_MS);
  }
  return { process, hub, intake, jiraPartition };
}

interface SharedBase {
  readonly fixture: ReturnType<typeof recoveryFixture>;
  readonly process: Awaited<ReturnType<typeof startOutbound>>;
  readonly config: SourcesConfig;
  readonly jiraPartition: string;
  readonly clock: ReturnType<typeof createScriptedClock>;
  issueSeq: number;
}

const sharedBases: SharedBase[] = [];
let sharedStartBase: SharedBase | undefined;
let sharedPollBase: SharedBase | undefined;

async function openSharedBase(): Promise<SharedBase> {
  const fixture = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  const config = buildConfig(fixture.dir, true, SHARED_CALLS_PER_HOUR);
  const process = await startOutbound(fixture, clock);
  const { hub } = process;
  await hub.addPartition(LINEAR_PARTITION);
  const jira = config.jira;
  if (!jira) throw new Error("expected Jira config in shared base");
  const jiraPartition = trackerPartition(jiraInstanceId(jira));
  await hub.addPartition(jiraPartition);
  const bootstrap = connectSources({
    config,
    secrets: readSourceSecrets(config),
    instanceId: initial.instanceId,
    storage: hub,
    clock,
    fetch: async () => linearReadyResponse(),
    onDefect: () => undefined,
  });
  await bootstrap.bindings.bind(TEAM, "operator", REPO);
  await bootstrap.bindings.bind(PROJECT_ID, "operator", REPO);
  await seedJiraInventory(hub, jiraPartition, "seed-scan-0", NOW_MS);
  const base: SharedBase = {
    fixture,
    process,
    config,
    jiraPartition,
    clock,
    issueSeq: 1,
  };
  sharedBases.push(base);
  return base;
}

interface HangCounter {
  hanging: number;
}

function hangUntilAborted(
  counter: HangCounter,
  signal?: AbortSignal | null,
): Promise<Response> {
  counter.hanging += 1;
  return new Promise((_resolve, reject) => {
    const fail = () => {
      counter.hanging -= 1;
      reject(new DOMException("aborted", "AbortError"));
    };
    if (signal?.aborted) {
      fail();
      return;
    }
    signal?.addEventListener("abort", fail, { once: true });
  });
}

function answerFor(
  mode: AnswerMode,
  endpoint: "issue" | "myself" | "project",
  counter: HangCounter,
  signal?: AbortSignal | null,
): Promise<Response> | Response {
  switch (mode) {
    case "200":
      if (endpoint === "issue") return jiraIssueResponse(SICK_ID, "PROJ-1");
      if (endpoint === "project") return json({ id: PROJECT_ID, key: "PROJ" });
      return json({ timeZone: "UTC" });
    case "401":
      return json({ message: "Unauthorized" }, 401);
    case "403":
      return json({ errorMessages: ["Forbidden"] }, 403);
    case "403-rate-limit":
      return json({ message: "Rate limit exceeded" }, 403, {
        "x-ratelimit-remaining": "0",
      });
    case "404":
      return json({ errorMessages: ["Not Found"] }, 404);
    case "429-retry-after":
      return json({ message: "Rate limited" }, 429, { "retry-after": "120" });
    case "429-no-retry-after":
      return json({ message: "Rate limited" }, 429);
    case "429-past-http-date":
      return json({ message: "Rate limited" }, 429, {
        "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT",
      });
    case "429-past-iso-reset":
      return json({ message: "Rate limited" }, 429, {
        "x-ratelimit-reset": "2020-01-01T00:00:00Z",
      });
    case "500":
      return json({ error: "server fault" }, 500);
    case "timeout":
      return hangUntilAborted(counter, signal);
    case "connection-refused":
      return Promise.reject(new TypeError("Connection refused"));
    case "bad-body-json":
      return new Response("{not-json", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    case "bad-body-shape":
      return json({});
  }
}

/** Drive an operation that may wait on simulated timeouts to completion,
 * advancing virtual time only while a simulated fetch is actually hanging. */
async function settleWithClock<T>(
  clock: ReturnType<typeof createScriptedClock>,
  counter: HangCounter,
  run: () => Promise<T>,
): Promise<T> {
  let done = false;
  let value!: T;
  let failed: unknown;
  let threw = false;
  const pending = run().then(
    (v) => {
      value = v;
      done = true;
    },
    (err) => {
      failed = err;
      threw = true;
      done = true;
    },
  );
  const limitAt = Date.now() + 15_000;
  while (!done && Date.now() < limitAt) {
    await Bun.sleep(5);
    if (!done && counter.hanging > 0) await clock.advance(500);
  }
  await pending;
  if (threw) throw failed;
  return value;
}

async function runMatrixRow(
  issueMode: AnswerMode,
  siteMode: AnswerMode,
  pathMode: PathMode,
) {
  const checkedMyself = isOutageMode(issueMode);
  const checkedProject = pathMode === "poll" && isAccessCheckOnPoll(issueMode);
  const siteChecked = checkedMyself || checkedProject;
  const expectsBreaker = siteChecked && isOutageMode(siteMode);
  const expectedBreakerCause =
    siteMode === "500" ? "server-fault" : "unreachable";
  const expectsQuota =
    isQuotaMode(issueMode) || (siteChecked && isQuotaMode(siteMode));
  const expectsRefused =
    (issueMode === "401" && !siteChecked) ||
    (siteChecked && siteMode === "401") ||
    (issueMode === "401" &&
      siteChecked &&
      siteMode !== "200" &&
      siteMode !== "bad-body-shape");

  let ownedFixture: ReturnType<typeof recoveryFixture> | undefined;
  let ownedProcess: Awaited<ReturnType<typeof startOutbound>> | undefined;
  let shared: SharedBase | undefined;
  let clock: ReturnType<typeof createScriptedClock>;
  let hub: Awaited<ReturnType<typeof startOutbound>>["hub"];
  let intake: ReturnType<typeof connectSources>;
  let jiraPartition: string;
  let sickId = SICK_ID;

  const sentPaths: string[] = [];
  const counter: HangCounter = { hanging: 0 };
  const customFetch: Fetch = async (url, init) => {
    const parsed = new URL(String(url));
    sentPaths.push(parsed.pathname);
    if (parsed.hostname !== "api.atlassian.com") return linearReadyResponse();
    if (parsed.pathname.endsWith(`/issue/${sickId}`)) {
      if (issueMode === "200")
        return jiraIssueResponse(sickId, `PROJ-${sickId}`);
      return await answerFor(issueMode, "issue", counter, init?.signal);
    }
    if (parsed.pathname.endsWith(`/issue/${HEALTHY_ID}`))
      return jiraIssueResponse(HEALTHY_ID, "PROJ-2");
    if (parsed.pathname.endsWith("/myself"))
      return await answerFor(siteMode, "myself", counter, init?.signal);
    if (parsed.pathname.endsWith(`/project/${PROJECT_ID}`))
      return await answerFor(siteMode, "project", counter, init?.signal);
    return json({ error: "unexpected" }, 500);
  };

  if (expectsBreaker) {
    ownedFixture = recoveryFixture();
    clock = createScriptedClock({ wallMs: NOW_MS });
    const config = buildConfig(ownedFixture.dir, true);
    const opened = await openConnected(
      ownedFixture,
      clock,
      config,
      customFetch,
    );
    ownedProcess = opened.process;
    hub = opened.hub;
    intake = opened.intake;
    if (!opened.jiraPartition)
      throw new Error("expected Jira partition in opened base");
    jiraPartition = opened.jiraPartition;
  } else {
    if (pathMode === "start") {
      sharedStartBase ??= await openSharedBase();
      shared = sharedStartBase;
    } else {
      sharedPollBase ??= await openSharedBase();
      shared = sharedPollBase;
      sickId = String(20_100 + shared.issueSeq++);
    }
    await shared.clock.advance(3_600_000);
    clock = shared.clock;
    hub = shared.process.hub;
    jiraPartition = shared.jiraPartition;
    intake = connectSources({
      config: shared.config,
      secrets: readSourceSecrets(shared.config),
      instanceId: initial.instanceId,
      storage: hub,
      clock,
      fetch: customFetch,
      onDefect: () => undefined,
    });
    await intake.bindings.bind(PROJECT_ID, "operator", REPO);
  }

  using limits = spyOn(AbortSignal, "timeout");
  limits.mockImplementation((ms) => {
    const ended = new AbortController();
    void clock.sleep(ms).then(() => ended.abort());
    return ended.signal;
  });

  try {
    const refresher = intake.issues?.refresher;
    const startOf = intake.issues?.jira?.startOf;
    expect(refresher).toBeDefined();
    expect(startOf).toBeDefined();
    if (!refresher || !startOf) return;

    let pollResult:
      | Awaited<ReturnType<typeof refresher.refreshUnmoved>>
      | undefined;
    let startResult: Awaited<ReturnType<typeof startOf>> | undefined;
    if (pathMode === "poll") {
      const captured = hub.captureSourceTarget({
        partition: jiraPartition,
        target: issueTarget(PROJECT_ID, sickId),
      });
      pollResult = await settleWithClock(clock, counter, () =>
        refresher.refreshUnmoved(
          captured,
          new AbortController().signal,
          "poll",
        ),
      );
    } else {
      startResult = await settleWithClock(clock, counter, () =>
        startOf(PROJECT_ID, sickId, new AbortController().signal),
      );
    }

    // 1. Exact request count on the triggering call (never more than 2).
    expect(sentPaths.length).toBe(siteChecked ? 2 : 1);
    if (pathMode === "start") {
      expect(startResult).toBe(issueMode === "200" ? "ready" : undefined);
    }

    // 2. Check Health (circuit breakers + sourceReads).
    const health = intake.sourceHealth([REPO_ID]);
    expect(health.hubCircuitBreakers.complete).toBe(true);
    if (expectsBreaker) {
      expect(health.hubCircuitBreakers.holds).toHaveLength(1);
      expect(health.hubCircuitBreakers.holds[0]).toMatchObject({
        scopeId: KEYS.jira,
        cause: expectedBreakerCause,
        recovery: { state: "open" },
      });
    } else {
      expect(health.hubCircuitBreakers.holds).toEqual([]);
    }

    const jiraRead = health.sourceReads?.find(
      ({ source }) => source === "jira",
    );
    expect(jiraRead).toBeDefined();

    if (pathMode === "poll") {
      if (issueMode === "200") {
        expect(pollResult).toMatchObject({ kind: "refreshed" });
      } else if (checkedProject && siteMode === "200") {
        expect(pollResult).toMatchObject({ kind: "absent" });
      } else if (expectsBreaker) {
        expect(pollResult).toMatchObject({
          kind: "unread",
          reason: "breaker-open",
        });
      } else if (expectsQuota) {
        expect(pollResult).toMatchObject({
          kind: "unread",
          reason: "quota-wait",
        });
        const activeQuotaMode = isQuotaMode(issueMode) ? issueMode : siteMode;
        const expectedWaitMs =
          activeQuotaMode === "429-retry-after" ? 120_000 : 2_000;
        if (pollResult?.kind === "unread") {
          expect(pollResult.holdUntilAtMs).toBe(
            clock.wallMs() + expectedWaitMs,
          );
        }
      } else if (
        (siteChecked &&
          (siteMode === "401" || siteMode === "403" || siteMode === "404")) ||
        (!siteChecked && issueMode === "401")
      ) {
        expect(pollResult).toMatchObject({
          kind: "unread",
          reason: "access-missing",
        });
      } else if (checkedProject && siteMode === "bad-body-shape") {
        expect(pollResult).toMatchObject({
          kind: "unread",
          reason: "not-visible",
        });
      } else if (
        issueMode === "bad-body-json" ||
        issueMode === "bad-body-shape" ||
        (siteChecked &&
          (siteMode === "bad-body-json" || siteMode === "bad-body-shape"))
      ) {
        expect(pollResult).toMatchObject({
          kind: "unread",
          reason: "invalid-reply",
        });
      } else {
        expect(pollResult).toMatchObject({
          kind: "unread",
          reason: issueMode === "500" ? "server-fault" : "unreachable",
        });
      }
    }

    if (expectsRefused) {
      expect(jiraRead?.state).toBe("refused");
      expect(intake.issues?.jira?.isReadable?.()).toBe(false);
    } else {
      expect(jiraRead?.state).toBe("ok");
      const expectUnreadable =
        pathMode === "poll" &&
        issueMode !== "200" &&
        !(checkedProject && siteMode === "200");
      if (expectUnreadable) {
        expect(jiraRead?.reason).toContain("1 issue could not be read");
      } else {
        expect(jiraRead?.reason).toBeNull();
      }
    }

    // 3. Run the next 3 start checks on a healthy issue and verify hold enforcement.
    const beforeNext = sentPaths.length;
    for (let i = 0; i < 3; i += 1) {
      const started = await startOf(
        PROJECT_ID,
        HEALTHY_ID,
        new AbortController().signal,
      );
      if (expectsBreaker || expectsQuota) expect(started).toBeUndefined();
      else expect(started).toBe("ready");
    }
    const nextCalls = sentPaths.length - beforeNext;
    expect(nextCalls).toBe(expectsBreaker || expectsQuota ? 0 : 3);

    // 4. For quota holds, verify recovery once the hold expires.
    if (expectsQuota) {
      const activeQuotaMode = isQuotaMode(issueMode) ? issueMode : siteMode;
      const waitMs = activeQuotaMode === "429-retry-after" ? 120_000 : 2_000;
      await clock.advance(waitMs);
      const afterWait = await startOf(
        PROJECT_ID,
        HEALTHY_ID,
        new AbortController().signal,
      );
      expect(afterWait).toBe("ready");
      expect(sentPaths.length - beforeNext).toBe(1);
    }
  } finally {
    // On shared poll base, close any open coverage gap left on sickId so the
    // next poll row starts with zero open gaps.
    if (shared && pathMode === "poll") {
      const cleanup = connectSources({
        config: shared.config,
        secrets: readSourceSecrets(shared.config),
        instanceId: initial.instanceId,
        storage: hub,
        clock: shared.clock,
        fetch: async (url) => {
          const parsed = new URL(String(url));
          if (parsed.pathname.endsWith(`/issue/${sickId}`))
            return jiraIssueResponse(sickId, `PROJ-${sickId}`);
          return linearReadyResponse();
        },
        onDefect: () => undefined,
      });
      await cleanup.issues?.refresher.refresh(
        { partition: jiraPartition, target: issueTarget(PROJECT_ID, sickId) },
        new AbortController().signal,
      );
    }
    ownedProcess?.[Symbol.dispose]();
    ownedFixture?.[Symbol.dispose]();
  }
}

describe("Jira sick-site matrix", () => {
  afterAll(() => {
    for (const base of sharedBases.splice(0)) {
      base.process[Symbol.dispose]();
      base.fixture[Symbol.dispose]();
    }
    sharedStartBase = undefined;
    sharedPollBase = undefined;
  });

  // Table 1A: every answer on the issue read x (poll, start check + 3 starts).
  for (const issueMode of ALL_ANSWERS) {
    const siteMode: AnswerMode = issueMode === "401" ? "401" : "200";
    for (const pathMode of ["poll", "start"] as const) {
      test(`issue-read matrix: issue ${issueMode} (site ${siteMode}) x ${pathMode}`, async () => {
        await runMatrixRow(issueMode, siteMode, pathMode);
      });
    }
  }

  // Table 1B-1: every non-200 site-check answer on /myself after issue 500 x (poll, start).
  for (const siteMode of NON_200_ANSWERS) {
    for (const pathMode of ["poll", "start"] as const) {
      test(`site-check matrix (/myself after 500): site ${siteMode} x ${pathMode}`, async () => {
        await runMatrixRow("500", siteMode, pathMode);
      });
    }
  }

  // Table 1B-2: every non-200 site-check answer on /myself after issue timeout and connection-refused.
  for (const issueMode of ["timeout", "connection-refused"] as const) {
    for (const siteMode of NON_200_ANSWERS) {
      for (const pathMode of ["poll", "start"] as const) {
        test(`site-check matrix (/myself after ${issueMode}): site ${siteMode} x ${pathMode}`, async () => {
          await runMatrixRow(issueMode, siteMode, pathMode);
        });
      }
    }
  }

  // Table 1B-3: every non-200 site-check answer on /project after poll 404 and plain 403.
  for (const issueMode of ["404", "403"] as const) {
    for (const siteMode of NON_200_ANSWERS) {
      test(`site-check matrix (/project after ${issueMode}): site ${siteMode} x poll`, async () => {
        await runMatrixRow(issueMode, siteMode, "poll");
      });
    }
  }
});

test("Jira off: Linear alone produces identical calls, DB rows, and Health to main", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  const config = buildConfig(f.dir, false);
  const urls: string[] = [];
  const { process, hub, intake } = await openConnected(
    f,
    clock,
    config,
    async (url) => {
      urls.push(String(url));
      return linearReadyResponse();
    },
  );
  using _proc = process;

  expect(intake.issues?.jira).toBeUndefined();
  expect(
    await intake.issues?.linear?.startOf?.(
      TEAM,
      "lin-1",
      new AbortController().signal,
    ),
  ).toBe("ready");
  expect(urls).toEqual(["https://api.linear.app/graphql"]);

  // Recording a Linear coverage gap leaves Linear Health untouched (no Jira read entry).
  expect(
    await hub.recordCoverageGap({
      partition: LINEAR_PARTITION,
      target: issueTarget(TEAM, "lin-unread"),
      reason: "server-fault",
      holdUntilAtMs: NOW_MS + 300_000,
      observedAtMs: NOW_MS,
      sent: true,
    }),
  ).toMatchObject({ ok: true });

  const health = intake.sourceHealth([REPO_ID]);
  expect(health.hubCircuitBreakers).toEqual({ complete: true, holds: [] });
  expect(
    (health.sourceReads ?? []).filter(({ source }) => source === "jira"),
  ).toEqual([]);
  const linearRead = health.sourceReads?.find(
    ({ source }) => source === "linear",
  );
  expect(linearRead?.reason).toBeNull();

  const rows = f.db
    .query<{ family: string; entity: string; binding: string }, []>(
      `SELECT family,entity,binding FROM event_record
        WHERE p='work' AND family IN ('breaker','outbound-budget')
        ORDER BY family,entity,revision`,
    )
    .all();
  expect(rows).toEqual([
    {
      family: "outbound-budget",
      entity: "linear-reads",
      binding: "https://api.linear.app/graphql",
    },
  ]);
});
