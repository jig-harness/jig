// Scope: Jira regression coverage for custom priorities, site cloud ID changes,
// access check file reads, and unchanged behavior when sources.jira is omitted.
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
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

test("7a: repeated Jira access checks do not re-read an unchanged token file or mountinfo, and still detect file changes", async () => {
  await using world = await openJiraHub();
  const { jira, clock, intake, jiraTokenFile } = world;
  jira.put(jiraIssue(1, clock.wallMs() - MINUTE));
  await using _running = intake.start();
  await world.pass(
    () =>
      intake.issues?.jira?.isReadable?.() === true &&
      itemOf(world, 1) !== undefined,
  );
  const check = intake.issues?.jira?.isReadable;
  if (!check) throw new Error("Jira access check missing");

  // Warm once, then verify repeated calls do neither readFileSync nor openSync.
  expect(check()).toBe(true);
  {
    using readSpy = spyOn(fs, "readFileSync");
    using openSpy = spyOn(fs, "openSync");
    for (let i = 0; i < 20; i += 1) expect(check()).toBe(true);
    expect(readSpy.mock.calls).toEqual([]);
    expect(openSpy.mock.calls).toEqual([]);
  }

  // Replacing the token file invalidates readability immediately without reading mountinfo.
  fs.writeFileSync(jiraTokenFile, `${JIRA_TOKEN}-rotated\n`, { mode: 0o600 });
  {
    using readSpy = spyOn(fs, "readFileSync");
    expect(check()).toBe(false);
    expect(
      readSpy.mock.calls.some(([target]) => target === "/proc/self/mountinfo"),
    ).toBe(false);
  }

  // An insecure mode is detected immediately and reported at most once while unchanged.
  fs.chmodSync(jiraTokenFile, 0o644);
  const defectsBefore = world.defects.length;
  for (let i = 0; i < 10; i += 1) expect(check()).toBe(false);
  expect(world.defects.length - defectsBefore).toBe(1);

  // Deleting the token file leaves the site unreadable without raising defects.
  fs.rmSync(jiraTokenFile);
  const defectsAfterDelete = world.defects.length;
  for (let i = 0; i < 10; i += 1) expect(check()).toBe(false);
  expect(world.defects.length).toBe(defectsAfterDelete);
});

test("7b: repeated Jira access checks while the token file is absent emit no defects and read no mountinfo", async () => {
  await using world = await openJiraHub({ hasToken: false });
  const check = world.intake.issues?.jira?.isReadable;
  if (!check) throw new Error("Jira access check missing");
  using readSpy = spyOn(fs, "readFileSync");
  for (let i = 0; i < 20; i += 1) expect(check()).toBe(false);
  expect(world.defects).toEqual([]);
  expect(readSpy.mock.calls).toEqual([]);
});

test("a Hub without sources.jira registers no Jira keys and reads Linear normally", async () => {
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
