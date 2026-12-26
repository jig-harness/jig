// Scope: one sick Jira issue versus a whole-site outage across SQLite and
// PostgreSQL — full 30-row decision matrix for {issue 500, 404, timeout} x
// {site check good, 5xx, timeout, 401, 429} x {poll, start check}, plus
// Jira-off Linear-only parity with main.
import { expect, spyOn, test } from "bun:test";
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

type IssueMode = "500" | "404" | "timeout";
type SiteMode = "good" | "5xx" | "timeout" | "401" | "429";
type PathMode = "poll" | "start";

const NOW_MS = 1_760_000_000_000;
const CALLS_PER_HOUR = 200;
const SICK_ID = "20001";
const HEALTHY_ID = "20002";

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

function buildConfig(dir: string, withJira: boolean): SourcesConfig {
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
    jira: jiraConfig(tokenFile, { callsPerHour: CALLS_PER_HOUR }),
  });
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
    const scope = { kind: "issues" as const, namespace: PROJECT_ID };
    const started = await hub.startInventoryScan({
      partition: jiraPartition,
      scope,
      scanBoundaryId: "seed-scan",
      grantRevision: 1,
      nowMs: NOW_MS - 60_000,
    });
    expect(started.ok).toBe(true);
    const finished = await hub.recordInventoryPage({
      partition: jiraPartition,
      scanBoundaryId: "seed-scan",
      grantRevision: 1,
      pageSeq: 1,
      totalPages: 1,
      complete: true,
      presentIds: [SICK_ID, HEALTHY_ID],
      nowMs: NOW_MS - 59_000,
    });
    expect(finished.ok).toBe(true);
  }
  return { process, hub, intake, jiraPartition };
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

function siteResponse(
  mode: SiteMode,
  pathname: string,
  counter: HangCounter,
  signal?: AbortSignal | null,
): Promise<Response> | Response {
  if (mode === "timeout") return hangUntilAborted(counter, signal);
  if (mode === "5xx") return json({ error: "down" }, 500);
  if (mode === "401") return json({ message: "Unauthorized" }, 401);
  if (mode === "429")
    return json({ message: "Rate limited" }, 429, { "retry-after": "120" });
  return pathname.includes("/project/")
    ? json({ id: PROJECT_ID, key: "PROJ" })
    : json({ timeZone: "UTC" });
}

function issueResponse(
  mode: IssueMode,
  counter: HangCounter,
  signal?: AbortSignal | null,
): Promise<Response> | Response {
  if (mode === "timeout") return hangUntilAborted(counter, signal);
  if (mode === "404") return json({ errorMessages: ["Not Found"] }, 404);
  return json({ error: "sick issue" }, 500);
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

const ISSUE_MODES: readonly IssueMode[] = ["500", "404", "timeout"];
const SITE_MODES: readonly SiteMode[] = [
  "good",
  "5xx",
  "timeout",
  "401",
  "429",
];
const PATH_MODES: readonly PathMode[] = ["poll", "start"];

for (const issueMode of ISSUE_MODES) {
  for (const siteMode of SITE_MODES) {
    for (const pathMode of PATH_MODES) {
      test(`matrix: issue ${issueMode} x site ${siteMode} x ${pathMode}`, async () => {
        using f = recoveryFixture();
        const clock = createScriptedClock({ wallMs: NOW_MS });
        using limits = spyOn(AbortSignal, "timeout");
        limits.mockImplementation((ms) => {
          const ended = new AbortController();
          void clock.sleep(ms).then(() => ended.abort());
          return ended.signal;
        });

        const sentPaths: string[] = [];
        const counter: HangCounter = { hanging: 0 };
        const config = buildConfig(f.dir, true);
        const { process, hub, intake, jiraPartition } = await openConnected(
          f,
          clock,
          config,
          async (url, init) => {
            const parsed = new URL(String(url));
            sentPaths.push(parsed.pathname);
            if (parsed.hostname !== "api.atlassian.com")
              return linearReadyResponse();
            if (parsed.pathname.endsWith(`/issue/${SICK_ID}`))
              return await issueResponse(issueMode, counter, init?.signal);
            if (parsed.pathname.endsWith(`/issue/${HEALTHY_ID}`))
              return jiraIssueResponse(HEALTHY_ID, "PROJ-2");
            if (
              parsed.pathname.endsWith("/myself") ||
              parsed.pathname.endsWith(`/project/${PROJECT_ID}`)
            )
              return await siteResponse(
                siteMode,
                parsed.pathname,
                counter,
                init?.signal,
              );
            return json({ error: "unexpected" }, 500);
          },
        );
        using _proc = process;

        // 1. Trigger the failing issue read on the chosen path.
        const refresher = intake.issues?.refresher;
        const startOf = intake.issues?.jira?.startOf;
        expect(refresher).toBeDefined();
        expect(startOf).toBeDefined();
        expect(jiraPartition).toBeDefined();
        if (!refresher || !startOf || !jiraPartition) return;
        let pollResult:
          | Awaited<ReturnType<typeof refresher.refreshUnmoved>>
          | undefined;
        if (pathMode === "poll") {
          const captured = hub.captureSourceTarget({
            partition: jiraPartition,
            target: issueTarget(PROJECT_ID, SICK_ID),
          });
          pollResult = await settleWithClock(clock, counter, () =>
            refresher.refreshUnmoved(
              captured,
              new AbortController().signal,
              "poll",
            ),
          );
        } else {
          const result = await settleWithClock(clock, counter, () =>
            startOf(PROJECT_ID, SICK_ID, new AbortController().signal),
          );
          expect(result).toBeUndefined();
        }

        const triggerCalls = sentPaths.length;
        const siteChecked = !(issueMode === "404" && pathMode === "start");
        const expectsBreaker =
          siteChecked && (siteMode === "5xx" || siteMode === "timeout");
        const expectedCause =
          siteMode === "5xx" ? "server-fault" : "unreachable";
        const expectsRefused = siteChecked && siteMode === "401";
        const expectsQuota = siteChecked && siteMode === "429";

        // Triggering call never sends more than 2 requests (1 when start check gets 404).
        expect(triggerCalls).toBe(siteChecked ? 2 : 1);

        // 2. Check Health (circuit breakers + sourceReads).
        const health = intake.sourceHealth([REPO_ID]);
        expect(health.hubCircuitBreakers.complete).toBe(true);
        if (expectsBreaker) {
          expect(health.hubCircuitBreakers.holds).toHaveLength(1);
          expect(health.hubCircuitBreakers.holds[0]).toMatchObject({
            scopeId: KEYS.jira,
            cause: expectedCause,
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
          if (siteMode === "good" && issueMode === "404") {
            expect(pollResult).toMatchObject({ kind: "absent" });
          } else if (expectsBreaker) {
            expect(pollResult).toMatchObject({
              kind: "unread",
              reason: "breaker-open",
            });
          } else if (expectsRefused) {
            expect(pollResult).toMatchObject({
              kind: "unread",
              reason: "access-missing",
            });
          } else if (expectsQuota) {
            expect(pollResult).toMatchObject({
              kind: "unread",
              reason: "quota-wait",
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
            !(siteMode === "good" && issueMode === "404");
          if (expectUnreadable) {
            expect(jiraRead?.reason).toContain("1 issue could not be read");
          } else {
            expect(jiraRead?.reason).toBeNull();
          }
        }

        // 3. Run the next 3 start checks on a healthy issue and count sent requests.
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
      });
    }
  }
}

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
