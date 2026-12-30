// Scope: Jira regression coverage for custom priorities, site cloud ID changes,
// and unchanged behavior when sources.jira is omitted.
import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  administrationSocket,
  openAdministration,
} from "../../packages/hub/src/program/administration-channel.ts";
import type { Fetch } from "../../packages/hub/src/adapters/sources/http.ts";
import { createHarness } from "../../packages/hub/src/core/__tests__/harness.ts";
import { initialRecord } from "../../packages/hub/src/core/breaker.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { buildJiraSource } from "../../packages/hub/src/program/jira-source.ts";
import { createSourceBindingCommands } from "../../packages/hub/src/program/source-binding-commands.ts";
import { breakerRegistry } from "../../packages/hub/src/program/source-breakers.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import {
  jiraBase,
  jiraInstanceId,
  readSourceSecrets,
  type SourcesConfig,
} from "../../packages/hub/src/program/sources-config.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import {
  CLOUD_ID,
  JIRA_PARTITION,
  JIRA_TOKEN,
  jiraIssue,
  openJiraHub,
  PROJECT_ID,
} from "./hub-jira-fixture.ts";
import {
  INSTANCE,
  LINEAR_PARTITION,
  makeIssue,
  openLinearHub,
  REPO,
  REPO_ID,
  TEAM,
} from "./hub-linear-fixture.ts";

setDefaultTimeout(90_000);

type World = Awaited<ReturnType<typeof openJiraHub>>;
const MINUTE = 60_000;

const itemOf = ({ hub }: World, number: number) =>
  hub.hub.sourceItem(
    JIRA_PARTITION,
    issueTarget(PROJECT_ID, String(20_000 + number)),
  );

function reconnect(world: World, config: SourcesConfig, customFetch?: Fetch) {
  return connectSources({
    config,
    secrets: readSourceSecrets(config),
    instanceId: INSTANCE,
    storage: world.hub.hub,
    clock: world.clock,
    fetch:
      customFetch ??
      (async () => {
        throw new Error("this Health check needs no network");
      }),
    onDefect: (defect) => world.defects.push(defect),
  });
}

test("2: replacing a standard priority with a custom one clears the stored rank", async () => {
  await using world = await openJiraHub();
  const { jira, clock, intake } = world;
  jira.put(
    jiraIssue(1, clock.wallMs() - MINUTE, {
      priority: { id: "2", name: "High" },
    }),
  );
  await using _running = intake.start();
  await world.pass(() => itemOf(world, 1)?.priority === 2);
  jira.put(
    jiraIssue(1, clock.wallMs(), {
      summary: "Custom priority applied",
      priority: { id: "9", name: "Expedite" },
    }),
  );
  await world.pass(
    () => itemOf(world, 1)?.title === "Custom priority applied",
    7 * MINUTE,
  );
  expect(jira.faults).toEqual([]);
  expect(itemOf(world, 1)?.priority).toBeNull();
});

test("a priority of the site's own is kept by what the repository's base lists", async () => {
  await using world = await openJiraHub();
  const { apis, jira, clock, parsed } = world;
  const text = "{issue_tracker: {jira: {priorities: {urgent: Expedite}}}}";
  const intake = reconnect(world, parsed, async (url, init) => {
    const { host, pathname, search } = new URL(url);
    if (host !== "api.github.com")
      return await fetch(new URL(pathname + search, jira.url), init);
    if (!String(init.body).includes("JigBase"))
      return await fetch(
        new URL(
          `/${host}${pathname}${search}`,
          apis.start.env.JIG_TEST_SOURCES_URL,
        ),
        init,
      );
    const { ownerId } = parsed.github?.repositories[0] ?? {};
    const repository = {
      databaseId: Number(REPO_ID),
      owner: { databaseId: Number(ownerId) },
      defaultBranchRef: { name: "main", target: { oid: "a".repeat(40) } },
      priorityPolicy: { isTruncated: false, text },
    };
    return Response.json({ data: { repository } });
  });
  const { issues } = intake;
  const [repository] = issues?.repositories ?? [];
  if (!issues || !repository) throw new Error("no repository to read");
  await using _running = intake.start();
  let hasBase = false;
  const reading = issues.reader.base(repository).then(({ ok }) => {
    hasBase = ok;
  });
  await world.pass(() => hasBase);
  await reading;
  for (const [number, name] of [
    [1, "EXPEDITE"],
    [2, "Zora Quillfeather"],
  ] as const)
    jira.put(
      jiraIssue(number, clock.wallMs(), {
        priority: { id: "9", name },
      }),
    );
  await world.pass(
    () => Boolean(itemOf(world, 1) && itemOf(world, 2)),
    7 * MINUTE,
  );
  using db = new Database(world.hub.config.databasePath, { readonly: true });
  const kept = db
    .query<{ value_text: string }, []>(
      "SELECT value_text FROM item_facet WHERE facet='issue-priority-gap' ORDER BY item",
    )
    .all();
  expect(kept.map(({ value_text }) => value_text)).toEqual([
    "listed:Expedite",
    "unlisted",
  ]);
});

async function verifyLiveRead(
  world: World,
  nextConfig: SourcesConfig,
  replacement: NonNullable<SourcesConfig["jira"]>,
) {
  const {
    jira,
    hub: { hub: storage },
  } = world;
  const nextPartition = trackerPartition(jiraInstanceId(replacement));
  await storage.addPartition(nextPartition);
  const live = reconnect(world, nextConfig, async (url, init) => {
    const parsedUrl = new URL(String(url));
    if (parsedUrl.hostname !== "api.atlassian.com")
      return new Response("{}", { status: 404 });
    const rewritten = parsedUrl.pathname.replace(
      `/ex/jira/${replacement.cloudId}/`,
      `/ex/jira/${CLOUD_ID}/`,
    );
    return await fetch(new URL(rewritten + parsedUrl.search, jira.url), init);
  });
  await live.bindings.bind(PROJECT_ID, "operator", REPO);
  await using _running = live.start();
  await world.pass(
    () =>
      storage.sourceItem(nextPartition, issueTarget(PROJECT_ID, "20001")) !==
      undefined,
    7 * MINUTE,
  );
  expect(
    world.defects.filter(({ cause }) =>
      String(cause).includes("outbound-record-damaged"),
    ),
  ).toEqual([]);
  expect(live.sourceHealth([REPO_ID]).hubCircuitBreakers.complete).toBe(true);
}

test("5: changing the Jira cloud ID allows a fresh outbound allowance and complete breaker Health", async () => {
  await using world = await openJiraHub();
  const {
    jira,
    clock,
    hub: { hub: storage },
    intake,
    parsed,
  } = world;
  const site = parsed.jira;
  if (!site) throw new Error("Jira was not configured");
  jira.put(jiraIssue(1, clock.wallMs() - MINUTE));
  {
    await using _running = intake.start();
    await world.pass(() => itemOf(world, 1) !== undefined);
  }
  expect(jira.faults).toEqual([]);

  const replacement = {
    ...site,
    cloudId: "22222222-2222-3333-4444-555555555555",
  };
  const nextConfig = { ...parsed, jira: replacement };
  const oldEntry = breakerRegistry(parsed)
    .list()
    .find(({ destination }) => destination === jiraBase(site));
  const newEntry = breakerRegistry(nextConfig)
    .list()
    .find(({ destination }) => destination === jiraBase(replacement));
  if (!oldEntry || !newEntry) throw new Error("Jira breaker entry missing");
  const oldKey = { key: oldEntry.key, destination: oldEntry.destination };
  const newKey = { key: newEntry.key, destination: newEntry.destination };

  const changed = reconnect(world, nextConfig);
  const breakerComplete = () =>
    changed.sourceHealth([REPO_ID]).hubCircuitBreakers.complete;
  const beforeBreakerHistory = breakerComplete();
  // A past breaker event remains even after the breaker has closed.
  expect(
    await storage.decideBreaker(oldKey, clock.wallMs, () => ({
      next: initialRecord(oldKey.key, 0),
      answer: null,
    })),
  ).toMatchObject({ ok: true });
  const afterBreakerHistory = breakerComplete();

  const nowMs = clock.wallMs();
  const grant = await storage.grantOutbound({
    ...newKey,
    windowStartAtMs: nowMs - (nowMs % (60 * MINUTE)),
    nowMs,
    limit: site.callsPerHour,
    atLeast: 1,
    block: 1,
  });
  expect({ beforeBreakerHistory, afterBreakerHistory, grant }).toMatchObject({
    beforeBreakerHistory: true,
    afterBreakerHistory: true,
    grant: { ok: true, answer: { kind: "granted" } },
  });

  await verifyLiveRead(world, nextConfig, replacement);
});

test("a Hub without sources.jira registers no Jira keys, preserves repeated Linear token defects, and reads Linear normally", async () => {
  const env = await openLinearHub();
  try {
    const issue = makeIssue("issue-1");
    env.linearServer.issues.set(issue.id, issue);
    expect(env.parsed.jira).toBeUndefined();
    expect(env.intake.issues?.jira).toBeUndefined();
    expect(
      breakerRegistry(env.parsed)
        .list()
        .filter(({ key }) => key.includes("jira")),
    ).toEqual([]);

    // Three repeated Linear token read failures stay three defects (not collapsed to one).
    const tokenFile = env.parsed.linear?.tokenFile;
    if (!tokenFile) throw new Error("Linear token file missing");
    const savedToken = readFileSync(tokenFile, "utf8");
    unlinkSync(tokenFile);
    const beforeDefects = env.defects.length;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await env.intake.issues?.refresher.refresh({
        partition: LINEAR_PARTITION,
        target: issueTarget(TEAM, `missing-token-${attempt}`),
      });
    }
    expect(
      env.defects
        .slice(beforeDefects)
        .filter(
          ({ stage, partition }) => stage === "read" && partition === "work",
        ),
    ).toHaveLength(3);
    writeFileSync(tokenFile, savedToken, { mode: 0o600 });

    await using _running = env.intake.start();
    await env.pass(
      () =>
        env.hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, issue.id))
          ?.repositoryId === REPO_ID,
      7 * MINUTE,
    );
    const health = env.intake.sourceHealth([REPO_ID]);
    expect(health.hubCircuitBreakers.complete).toBe(true);
    expect(
      health.degradedSources.filter((name) => name.startsWith("jira:")),
    ).toEqual([]);
    expect(
      (health.sourceReads ?? []).filter(({ source }) => source === "jira"),
    ).toEqual([]);
  } finally {
    await env.close();
  }
});

test("administration dispatch names Linear key when Jira is off and tracker key when Jira is on", async () => {
  for (const [hasJira, expected] of [
    [
      false,
      "name the issue as <owner>/<repository>#<number>, or by its Linear key",
    ],
    [
      true,
      "name the issue as <owner>/<repository>#<number>, or by its tracker key",
    ],
  ] as const) {
    const directory = mkdtempSync(join(tmpdir(), "jig-dispatch-jira-name-"));
    const databasePath = join(directory, "hub.db");
    const channel = await openAdministration(
      { databasePath, instanceId: "hub", fenceToken: 1 },
      {
        quarantine: () => ({ active: false }),
        hasJira,
        dispatch: async () => ({}),
      } as never,
      console.error,
    );
    try {
      const reply = (await (
        await fetch("http://localhost/", {
          unix: administrationSocket(databasePath),
          method: "POST",
          body: JSON.stringify({
            command: "dispatch",
            instanceId: "hub",
            issue: "ENG-0",
          }),
        })
      ).json()) as { code?: string; reason?: string };
      expect(reply).toMatchObject({
        code: "invalid-request",
        reason: expected,
      });
    } finally {
      await channel[Symbol.asyncDispose]();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

const ISSUE_PATH = "/rest/api/3/issue/{issueIdOrKey}";
const PROJECT_PATH = "/rest/api/3/project/{projectIdOrKey}";
const JIRA_TARGET = issueTarget(PROJECT_ID, "20001");
const LINEAR_TARGET = issueTarget(TEAM, "issue-1");

function openStandInReader(world: World) {
  const { jira, parsed } = world;
  const harness = createHarness();
  const {
    readers: [reader],
  } = buildJiraSource({
    config: parsed,
    governed: { ...harness, registry: breakerRegistry(parsed) },
    http: {
      ...harness,
      requestId: randomUUID,
      fetch: async (url, init) => {
        const { pathname, search } = new URL(url);
        return await fetch(new URL(pathname + search, jira.url), init);
      },
    },
    scope: {
      check: async () => ({ kind: "served", authorityGeneration: 1 }),
    },
    token: (path) => () => readFileSync(path, "utf8").trim(),
  });
  if (!reader) throw new Error("Jira reader was not configured");
  return reader;
}

for (const by of ["ID", "number"] as const) {
  test(`1: issue by ${by} stays unresolved on 401 during token rotation, while 403 and 404 with a good project read stay absent`, async () => {
    await using world = await openJiraHub();
    const { jira, jiraTokenFile } = world;
    jira.put(jiraIssue(1, world.clock.wallMs()));
    const nextToken = `${JIRA_TOKEN}-renewed`;
    const reader = openStandInReader(world);
    let refused = false;
    jira.state.override = ({ path }) => {
      if (path !== ISSUE_PATH || refused) return;
      refused = true;
      writeFileSync(jiraTokenFile, `${nextToken}\n`);
      jira.state.token = nextToken;
      return Response.json(
        { errorMessages: ["Token expired"] },
        { status: 401 },
      );
    };
    const { signal } = new AbortController();
    const answer =
      by === "ID"
        ? await reader.read(
            { partition: JIRA_PARTITION, target: JIRA_TARGET },
            signal,
          )
        : await reader.issueNumbered(PROJECT_ID, 1, signal);
    expect(refused).toBe(true);
    expect(jira.faults).toEqual([]);
    expect(jira.requests.some(({ path }) => path === PROJECT_PATH)).toBe(false);
    if (by === "ID")
      expect(answer).toMatchObject({
        ok: false,
        failure: { code: "access-missing", credentialRefused: true },
      });
    else expect(answer).toBeUndefined();

    // A repeat with the renewed token confirms the issue still exists.
    expect(await reader.issueNumbered(PROJECT_ID, 1, signal)).toEqual({
      teamKey: "PROJ",
      itemId: "20001",
    });

    // 403 and 404 for the issue with a working project read still mean no such issue.
    for (const statusCode of [403, 404] as const) {
      const before = jira.requests.length;
      jira.state.override = ({ path }) =>
        path === ISSUE_PATH
          ? Response.json(
              { errorMessages: ["Not found"] },
              { status: statusCode },
            )
          : undefined;
      const missing =
        by === "ID"
          ? await reader.read(
              { partition: JIRA_PARTITION, target: JIRA_TARGET },
              signal,
            )
          : await reader.issueNumbered(PROJECT_ID, 1, signal);
      expect(
        jira.requests.slice(before).some(({ path }) => path === PROJECT_PATH),
      ).toBe(true);
      if (by === "ID")
        expect(missing).toEqual({
          ok: true,
          value: { kind: "absent", authorityGeneration: 1 },
        });
      else expect(missing).toEqual({ teamKey: "PROJ" });
    }
  });
}

test("3: listing 101 unchanged issues sends zero direct reads, while a changed issue or expired gap sends one", async () => {
  await using world = await openJiraHub({
    pageSize: 100,
    callsPerHour: 10_000,
  });
  const { jira, clock, hub, intake } = world;
  const createdAtMs = clock.wallMs() - 2 * 24 * 60 * MINUTE;
  jira.put(
    ...Array.from({ length: 101 }, (_, index) =>
      jiraIssue(index + 1, createdAtMs, { labels: [] }),
    ),
  );
  const listingOf = () =>
    hub.hub.linearListingProgress(JIRA_PARTITION, PROJECT_ID);

  await using _running = intake.start();
  await world.pass(
    () =>
      itemOf(world, 101) !== undefined && listingOf().backfill === undefined,
    12 * MINUTE,
  );
  expect(
    Array.from({ length: 101 }, (_, index) => itemOf(world, index + 1)).every(
      (item) => item !== undefined,
    ),
  ).toBe(true);

  async function nextRound() {
    const from = jira.requests.length;
    const throughMs = listingOf().changes?.throughMs ?? 0;
    await world.pass(
      () => (listingOf().changes?.throughMs ?? 0) > throughMs,
      7 * MINUTE,
    );
    const health = intake.sourceHealth([REPO_ID]);
    return {
      directReads: jira.requests
        .slice(from)
        .filter(({ path }) => path === ISSUE_PATH).length,
      backfillCursor: listingOf().backfill?.cursor ?? null,
      degraded: health.degradedSources.includes(`jira:${REPO}`),
      jiraState: health.sourceReads?.find(({ source }) => source === "jira")
        ?.state,
    };
  }

  for (const round of [await nextRound(), await nextRound()]) {
    expect(round).toEqual({
      directReads: 0,
      backfillCursor: null,
      degraded: false,
      jiraState: "ok",
    });
  }

  // Changing one issue triggers exactly one direct read on the next pass.
  jira.put(
    jiraIssue(1, clock.wallMs(), {
      summary: "Single updated issue",
      labels: ["changed"],
    }),
  );
  const afterEdit = await nextRound();
  expect(afterEdit).toEqual({
    directReads: 1,
    backfillCursor: null,
    degraded: false,
    jiraState: "ok",
  });
  expect(itemOf(world, 1)?.title).toBe("Single updated issue");

  // An open coverage gap on one unchanged issue heals in one direct read after its hold ends.
  expect(
    await hub.hub.recordCoverageGap({
      partition: JIRA_PARTITION,
      target: issueTarget(PROJECT_ID, "20002"),
      reason: "server-fault",
      observedAtMs: clock.wallMs(),
      holdUntilAtMs: clock.wallMs() + MINUTE,
    }),
  ).toMatchObject({ ok: true });
  const afterHeal = await nextRound();
  expect(afterHeal).toEqual({
    directReads: 1,
    backfillCursor: null,
    degraded: false,
    jiraState: "ok",
  });
  expect(jira.faults).toEqual([]);
});

test("4: removing Jira or changing cloudId clears stale Jira gaps from Health without hiding Linear gaps", async () => {
  await using world = await openJiraHub();
  const { jira, linearServer, clock, hub, intake, parsed } = world;
  jira.put(jiraIssue(1, clock.wallMs() - MINUTE));
  const linearIssue = makeIssue("issue-1");
  linearServer.issues.set(linearIssue.id, linearIssue);
  {
    await using _running = intake.start();
    await world.pass(
      () =>
        itemOf(world, 1)?.repositoryId === REPO_ID &&
        hub.hub.sourceItem(LINEAR_PARTITION, LINEAR_TARGET)?.repositoryId ===
          REPO_ID &&
        intake.sourceHealth([REPO_ID]).degradedSources.length === 0,
      7 * MINUTE,
    );
  }
  const nowMs = clock.wallMs();
  expect(
    await hub.hub.recordCoverageGap({
      partition: JIRA_PARTITION,
      target: JIRA_TARGET,
      reason: "not-visible",
      observedAtMs: nowMs,
      holdUntilAtMs: nowMs + MINUTE,
    }),
  ).toMatchObject({ ok: true });
  expect(intake.sourceHealth([REPO_ID]).degradedSources).toEqual([
    `jira:${REPO}`,
  ]);

  // Removing Jira drops the uncloseable Jira gap instead of reporting Jira or blaming Linear.
  const { jira: removedSite, ...withoutJira } = parsed;
  if (!removedSite) throw new Error("Jira was not configured");
  expect(
    reconnect(world, withoutJira).sourceHealth([REPO_ID]).degradedSources,
  ).toEqual([]);

  // Changing cloudId to a healthy replacement site also drops the old site gap once scanned.
  const replacement = {
    ...removedSite,
    cloudId: "22222222-2222-3333-4444-555555555555",
  };
  const nextConfig = { ...parsed, jira: replacement };
  await verifyLiveRead(world, nextConfig, replacement);
  expect(
    reconnect(world, nextConfig).sourceHealth([REPO_ID]).degradedSources,
  ).toEqual([]);

  // An active Linear gap still appears after Jira is removed.
  expect(
    await hub.hub.recordCoverageGap({
      partition: LINEAR_PARTITION,
      target: LINEAR_TARGET,
      reason: "not-visible",
      observedAtMs: nowMs,
      holdUntilAtMs: nowMs + MINUTE,
    }),
  ).toMatchObject({ ok: true });
  expect(
    reconnect(world, withoutJira).sourceHealth([REPO_ID]).degradedSources,
  ).toEqual([`linear:${REPO}`]);
});

test("6: source-binding errors name Jira projects when Jira is configured and stay unchanged when Jira is off", async () => {
  await using world = await openJiraHub();
  const { parsed, hub } = world;
  const { jira: _jira, ...withoutJira } = parsed;
  const makeCommands = (config: SourcesConfig) =>
    createSourceBindingCommands({
      config: { ...config, registries: [] },
      storage: hub.hub,
      nowMs: () => Date.UTC(2026, 6, 1, 12, 0, 0),
      instanceId: INSTANCE,
      scope: { check: async () => ({ kind: "outside" }) },
      keepsRegistry: async () => false,
      registryOf: () => undefined,
      onChange: () => undefined,
    });

  const withJira = makeCommands(parsed);
  await expect(withJira.bind("unknown-source", "operator")).rejects.toThrow(
    "the configuration names no such repository, team or project",
  );
  await expect(
    withJira.bind(PROJECT_ID, "operator", "other/repo"),
  ).rejects.toThrow(
    `sources.jira.projects does not map ${PROJECT_ID} to other/repo. Nothing was changed`,
  );
  await expect(withJira.bind(REPO, "operator", "other/repo")).rejects.toThrow(
    "name a second repository only after a team or project",
  );

  const without = makeCommands(withoutJira);
  await expect(without.bind("unknown-source", "operator")).rejects.toThrow(
    "the configuration names no such repository or team",
  );
  await expect(without.bind(TEAM, "operator", "other/repo")).rejects.toThrow(
    `teamRepositories does not map ${TEAM} to other/repo. Nothing was changed`,
  );
  await expect(without.bind(REPO, "operator", "other/repo")).rejects.toThrow(
    "name a second repository only after a team",
  );
});
