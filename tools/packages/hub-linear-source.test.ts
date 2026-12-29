// Scope: read-only Linear source beside GitHub over a real loopback stand-in
// Linear GraphQL server, real SQLite recovered storage, governed transport,
// scheduled cursor-paged listing, complexity rate-limit holds, and pickup offers.
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostAttempts } from "../../packages/dispatcher/src/host/attempt.ts";
import type { Runner } from "../../packages/dispatcher/src/host/config.ts";
import { ToolFailed } from "../../packages/dispatcher/src/host/process.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import { createGraphqlTransport } from "../../packages/hub/src/adapters/sources/graphql-transport.ts";
import {
  createIssueLister,
  createLinearReader,
  createSourceRefresher,
  issueTarget,
} from "../../packages/hub/src/intake/index.ts";
import {
  createPickups,
  startPickups,
} from "../../packages/hub/src/program/pickups.ts";
import { governance } from "../../packages/hub/src/program/sources.ts";
import {
  readSources,
  readSourceSecrets,
} from "../../packages/hub/src/program/sources-config.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { openDisk } from "./dispatcher-loop-fixture.ts";
import {
  EARLY,
  LATE,
  LINEAR_OAUTH_TOKEN,
  LINEAR_PARTITION,
  LINEAR_PERSONAL_KEY,
  makeIssue,
  openLinearHub,
  PICKUP_LABEL,
  REPO,
  REPO_ID,
  TEAM,
  WORKSPACE,
} from "./hub-linear-fixture.ts";
import { stubRunners } from "./hub-linear-e2e-harness.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { sourcesConfig, until } from "./hub-sources-fixture.ts";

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
    chmodSync(base.linear.tokenFile, 0o400);
    expect(() => readSourceSecrets(parsed)).toThrow("insecure-secret-file");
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
      { ...base.linear, teamRepositories: { [TEAM]: {} } },
      { ...base.linear, teamRepositories: { [TEAM]: { byLabel: {} } } },
      {
        ...base.linear,
        teamRepositories: { [TEAM]: { byLabel: { " web": REPO_ID } } },
      },
      {
        ...base.linear,
        teamRepositories: {
          [TEAM]: { byLabel: { web: REPO_ID }, others: REPO_ID },
        },
      },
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

describe("a team whose issues go to repositories by label", () => {
  test("is read beside one with a single repository, and an unconfigured repository is refused by its setting", () => {
    const cwd = mkdtempSync(join(tmpdir(), "jig-linear-cfg-label-"));
    directories.push(cwd);
    const base = sourcesConfig(cwd);
    const [first] = base.github.repositories;
    const github = {
      ...base.github,
      repositories: [first, { ...first, name: "other", repositoryId: "1002" }],
    };
    const linear = {
      ...base.linear,
      teamIds: [TEAM, "team-2"],
      pickupLabel: PICKUP_LABEL,
    };
    const labelled = {
      default: REPO_ID,
      byLabel: { "repo:other": "1002", "repo:sample": REPO_ID },
    };
    const teamRepositories = { [TEAM]: labelled, "team-2": REPO_ID };
    expect(
      readSources({ ...base, github, linear: { ...linear, teamRepositories } })
        .linear?.teamRepositories,
    ).toEqual(teamRepositories);
    for (const wrong of [
      { ...labelled, default: "9999" },
      { byLabel: { ...labelled.byLabel, "repo:gone": "9999" } },
    ])
      expect(() =>
        readSources({
          ...base,
          github,
          linear: {
            ...linear,
            teamRepositories: { ...teamRepositories, [TEAM]: wrong },
          },
        }),
      ).toThrow("teamRepositories names an unconfigured repository");
  });
});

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

    const openCalls = linearServer.requests.filter(
      (r) => r.operation === "JigLinearOpenIssues",
    );
    expect(openCalls.length).toBeGreaterThanOrEqual(2);
    expect(openCalls[0]?.authorization).toBe(LINEAR_PERSONAL_KEY);
    expect(openCalls[0]?.variables).toEqual({ team: TEAM, cursor: null });
    expect(openCalls[1]?.variables).toEqual({ team: TEAM, cursor: "page-2" });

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

    writeFileSync(tokenFile, `${LINEAR_OAUTH_TOKEN}\n`, { mode: 0o600 });
    linearServer.setExpectedAuth(() => `Bearer ${LINEAR_OAUTH_TOKEN}`);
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
    expect(defects).toEqual([]);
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

  test("stops listing pass on Linear complexity rate-limit headers and backs off before the complexity reset", async () => {
    let resetAtMs = 0;
    let quotaSpent = true;
    await using env = await openLinearHub({
      pageSize: 1,
      overrideLinear(req) {
        if (
          req.operation === "JigLinearOpenIssues" &&
          req.variables.cursor === "page-1" &&
          quotaSpent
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

    const governed = governance({ config: parsed, clock });
    const transport = createGraphqlTransport({
      fetch: (url, init) => {
        const { pathname, search } = new URL(url);
        return fetch(new URL(pathname + search, linearServer.url), init);
      },
      clock,
      budget: governed.budget,
      store: governed.store,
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
      quotaResetAtMs: transport.quotaResetAtMs,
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
    const holdUntilAtMs = clock.wallMs() + 2_000;
    expect(result.holdUntilAtMs).toBe(holdUntilAtMs);
    expect(
      linearServer.requests.filter(
        (r) => r.operation === "JigLinearOpenIssues",
      ),
    ).toHaveLength(2);
    const sent = linearServer.requests.length;
    const held = await reader.openIssues(TEAM, null);
    expect(held).toMatchObject({
      ok: false,
      failure: { code: "quota-wait", holdUntilAtMs },
    });
    expect(linearServer.requests).toHaveLength(sent);
    await clock.advance(2_000);
    expect(await reader.openIssues(TEAM, "page-1")).toMatchObject({
      ok: false,
      failure: { code: "quota-wait", holdUntilAtMs: clock.wallMs() + 4_000 },
    });
    await clock.advance(4_000);
    resetAtMs = clock.wallMs() + 1_000;
    expect(await reader.openIssues(TEAM, "page-1")).toMatchObject({
      ok: false,
      failure: { code: "quota-wait", holdUntilAtMs: resetAtMs },
    });
    await clock.advance(1_000);
    quotaSpent = false;
    expect((await reader.openIssues(TEAM, null)).ok).toBe(true);

    quotaSpent = true;
    resetAtMs = clock.wallMs() + 1_000_000_000_000;
    expect(await reader.openIssues(TEAM, "page-1")).toMatchObject({
      ok: false,
      failure: {
        code: "quota-wait",
        holdUntilAtMs: clock.wallMs() + 2_000,
      },
    });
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

    const batch = await feed.poll(null);
    const offeredIds = batch.events.map((e) =>
      "workId" in e.payload ? e.payload.workId : "",
    );
    expect(offeredIds).toEqual([
      `issue:${WORKSPACE}:${TEAM}:iss-urgent`,
      `issue:${WORKSPACE}:${TEAM}:iss-low`,
    ]);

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
    expect(env.defects).toEqual([]);
  });

  test("startPickups runs when only sources.linear.pickupLabel is set, and holds an unbound Linear team as not-enrolled", async () => {
    await using env = await openLinearHub({
      linearPickupLabel: PICKUP_LABEL,
      bindTeam: false,
    });
    const { intake, hub, clock } = env;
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

    const batch = await feed.poll(null);
    expect(
      batch.events.map((e) => ("workId" in e.payload ? e.payload.workId : "")),
    ).toEqual([`issue:github.com:${REPO_ID}:12`]);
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

  test("re-reads unchanged Linear issues when teamRepositories changes so Work visibility updates", async () => {
    await using env = await openLinearHub({ pageSize: 50 });
    const { linearServer, clock, parsed, hub } = env;
    linearServer.issues.set("iss-remap", makeIssue("iss-remap"));
    const governed = governance({ config: parsed, clock });
    const transport = createGraphqlTransport({
      fetch: (url, init) => {
        const { pathname, search } = new URL(url);
        return fetch(new URL(pathname + search, linearServer.url), init);
      },
      clock,
      budget: governed.budget,
      store: governed.store,
      requestId: () => randomBytes(8).toString("hex"),
      source: "linear",
      key: "linear-reads",
      token: () => LINEAR_PERSONAL_KEY,
    });
    const makeLister = (repoId: string | null) => {
      const reader = createLinearReader({
        governed,
        key: "linear-reads",
        scope: {
          check: async () => ({ kind: "served", authorityGeneration: 1 }),
        },
        transport: transport.send,
        requestId: () => randomBytes(8).toString("hex"),
        organizationId: WORKSPACE,
        ...(repoId ? { teamRepositories: new Map([[TEAM, repoId]]) } : {}),
      });
      const refresher = createSourceRefresher({
        storage: hub.hub,
        readers: [reader],
        nowMs: clock.wallMs,
        onDefect: () => undefined,
      });
      return createIssueLister({
        sourceInstanceId: WORKSPACE,
        storage: hub.hub,
        reader,
        refresher,
        repositoryFor: () => repoId,
        nowMs: clock.wallMs,
        onDefect: () => undefined,
      });
    };

    await makeLister(null).list(TEAM, new AbortController().signal);
    expect(
      hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, "iss-remap"))
        ?.repositoryId,
    ).toBeNull();

    const remapped = await makeLister(REPO_ID).list(
      TEAM,
      new AbortController().signal,
    );
    expect(remapped.read).toBe(1);
    expect(
      hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, "iss-remap"))
        ?.repositoryId,
    ).toBe(REPO_ID);

    // A prior failed detail read can leave a gap on an unchanged issue.
    const target = issueTarget(TEAM, "iss-remap");
    const gap = await hub.hub.recordCoverageGap({
      partition: LINEAR_PARTITION,
      target,
      reason: "invalid-reply",
      holdUntilAtMs: null,
      observedAtMs: clock.wallMs(),
    });
    expect(gap.ok).toBe(true);
    expect(hub.hub.openCoverageGaps(LINEAR_PARTITION, 10)).toHaveLength(1);
    await makeLister(REPO_ID).list(TEAM, new AbortController().signal);
    expect(hub.hub.openCoverageGaps(LINEAR_PARTITION, 10)).toEqual([]);
  });

  test("explicit source_state='closed' overrides an open workflow in pickupWork", async () => {
    await using env = await openLinearHub({ linearPickupLabel: PICKUP_LABEL });
    const { hub, clock } = env;
    const workId = `issue:${WORKSPACE}:${TEAM}:iss-partial-closed`;
    await hub.hub.recordSourceObservation({
      kind: "tracker",
      trust: "trusted",
      coverage: "partial",
      observation: {
        sourceInstanceId: WORKSPACE,
        namespace: TEAM,
        itemId: "iss-partial-closed",
        issueKey: "ENG-88",
        title: "Closed with stale open workflow",
        state: "closed",
        workflowState: "queued",
        closedAtMs: null,
        issueLabels: [PICKUP_LABEL],
        blockedBy: [],
        sourceRevision: 1,
        observedAtMs: clock.wallMs(),
      },
    });
    const work = hub.hub.pickupWork({
      partition: LINEAR_PARTITION,
      repositoryIds: [TEAM],
      label: PICKUP_LABEL,
      workIdOf: () => workId,
    });
    expect(work.issues).toEqual([]);
  });

  test.each<
    [
      string,
      (() => Promise<{ labels: string[] }>) | undefined,
      "tool-mismatch" | "refused-for-now",
      string,
    ]
  >([
    [
      "on a host that reads no Linear issue",
      undefined,
      "tool-mismatch",
      "This host reads only GitHub issues for pickup",
    ],
    [
      "whose label names a runner the host does not have",
      async () => ({ labels: ["runner:other"] }),
      "tool-mismatch",
      "This host has no runner named other",
    ],
    [
      "that Linear does not show for a moment",
      () => Promise.reject(new ToolFailed("Linear did not answer")),
      "refused-for-now",
      "Linear did not answer",
    ],
  ])(
    "a Linear pickup %s is not claimed",
    async (_name, readIssue, outcome, reason) => {
      let claimed = 0;
      const events: { event: string; details?: object }[] = [];
      const runner: Runner = {
        name: "claude",
        kind: "claude",
        model: "claude-sonnet-5-5",
        procedure: "do-item",
        minutes: 45,
        slots: 1,
      };
      const seats = openSeats(
        { runners: [runner], limit: 1 },
        () => true,
        () => undefined,
      );
      const attempts = hostAttempts(
        {
          ...(readIssue ? { linear: { readIssue } as never } : {}),
          ownIssues: async () => new Set(),
          config: {
            runners: [runner],
            repositories: { [REPO]: process.cwd() },
            registries: {},
            attempts: "/tmp/unused-attempts",
            unpublished: "/tmp/unused-unpublished",
            git: "/usr/bin/git",
            gh: "/usr/bin/gh",
            harness: {
              program: "/usr/bin/true",
              manifestDigest: "a".repeat(64),
              packageDigest: "b".repeat(64),
            },
            isPaused: () => false,
          } as never,
          hub: {
            claim: async () => {
              claimed += 1;
              throw new HubFixtureError("must not claim Linear pickup");
            },
          } as never,
          slots: {} as never,
          disk: openDisk(),
          ledger: {} as never,
          finish: async () => undefined,
          clock: {
            now: () => 1_765_900_000_000,
            sleep: async () => undefined,
          } as never,
          log: (event, details) =>
            events.push({ event, ...(details ? { details } : {}) }),
        },
        seats,
        stubRunners(),
        new AbortController().signal,
      );
      const result = await attempts.take({
        streamSeq: 1,
        offerId: "offer-linear-1",
        workId: `issue:${WORKSPACE}:${TEAM}:12`,
        repo: REPO,
        actionKind: "pickup",
        target: { targetKind: "pickup", itemId: "12", baseSha: "a".repeat(40) },
        evidenceRevision: 1,
        evaluationGeneration: 1,
        grantRevision: 1,
        offerExpiresAtMs: 1_765_900_600_000,
      });
      expect(result).toEqual(
        outcome === "refused-for-now"
          ? outcome
          : { reason: outcome, legacy: "refused" },
      );

      expect(claimed).toBe(0);
      expect(events).toContainEqual({
        event: "not-claimed",
        details: {
          workId: `issue:${WORKSPACE}:${TEAM}:12`,
          reason,
        },
      });
    },
  );
});
