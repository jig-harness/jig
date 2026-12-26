// Scope: Jira regression coverage for custom priorities, site cloud ID changes,
// and unchanged behavior when sources.jira is omitted.
import { expect, setDefaultTimeout, test } from "bun:test";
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
import { initialRecord } from "../../packages/hub/src/core/breaker.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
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
