// Scope: a Hub that reads one Jira Cloud project beside GitHub and Linear, over
// real loopback servers: listing, direct reads, offers, late search results,
// spent quotas and the token file.
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { workRows } from "../../packages/hub/src/adapters/viewer/work-rows.ts";
import { nativeViewerRepositories } from "../../packages/hub/src/program/connectors-config.ts";
import { mergeRepositories } from "../../packages/hub/src/program/sources-config.ts";
import { createDispatch } from "../../packages/hub/src/program/dispatch.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import {
  JIRA_INSTANCE,
  JIRA_PARTITION,
  JIRA_TOKEN,
  jiraIssue,
  openJiraHub,
  PROJECT_ID,
  SITE,
  status,
} from "./hub-jira-fixture.ts";
import {
  INSTANCE,
  LINEAR_PARTITION,
  makeIssue,
  REPO,
  REPO_ID,
  TEAM,
} from "./hub-linear-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";

// A busy machine takes longer to answer over the loopback.
setDefaultTimeout(60_000);

type World = Awaited<ReturnType<typeof openJiraHub>>;

const MINUTE = 60_000;
const READER: ViewerAccess = {
  instanceId: INSTANCE,
  principalId: "reader",
  principalKind: "human",
  audience: "browser",
  grantRevision: 1,
  grantExpiresAtMs: Number.MAX_SAFE_INTEGER,
  scopeDigest: "",
  repositories: [REPO],
  capabilities: ["work.read"],
  fleetScope: "none",
  teamIds: [],
  visibleHostIds: [],
};
const itemOf = ({ hub }: World, number: number) =>
  hub.hub.sourceItem(
    JIRA_PARTITION,
    issueTarget(PROJECT_ID, String(20_000 + number)),
  );
const workId = (number: number) =>
  `issue:${JIRA_INSTANCE}:${PROJECT_ID}:${20_000 + number}`;
const changesOf = ({ hub }: World) =>
  hub.hub.linearListingProgress(JIRA_PARTITION, PROJECT_ID).changes;
const searches = ({ jira }: World, text: string) =>
  jira.requests.filter(({ query }) => query.jql?.includes(text));
const degraded = ({ intake }: World) =>
  intake.sourceHealth([REPO_ID]).degradedSources;

/** The row of an issue as the page and the app get it. */
function rowOf({ hub, clock, parsed }: World, number: number) {
  const { rowOf } = workRows({
    storage: hub.hub,
    repositories: nativeViewerRepositories(mergeRepositories(parsed)),
  });
  const work = hub.hub
    .openWorkItems([REPO_ID], 50)
    .items.find((item) => item.workId === workId(number));
  return work && rowOf(work, READER, clock.wallMs());
}

/** Evaluate the marked issues once, and answer with the work now offered. */
async function offeredBy({ intake, hub, clock, feed }: World) {
  const { issues: source } = intake;
  if (!source) throw new HubFixtureError("the Hub reads no issues");
  await createPickups({
    storage: hub.hub,
    clock: { wallMs: clock.wallMs, sleep: async () => "elapsed" as const },
    random: randomBytes,
    source,
    inTurn: (run) => run(),
  }).evaluate(new AbortController().signal);
  const { events } = await feed.poll(null);
  return events.flatMap(({ payload }) =>
    "workId" in payload ? payload.workId : [],
  );
}

const dispatchOf = ({ hub, clock, intake }: World) =>
  createDispatch({
    storage: hub.hub,
    clock,
    random: randomBytes,
    source: intake.issues,
    inTurn: (run) => run(),
  });

/** Start the Hub and wait until a whole pass over the project has ended. */
async function started(world: World) {
  const running = world.intake.start();
  await world.pass(() => changesOf(world)?.cursor === null, 6 * MINUTE);
  return running;
}

test("a Jira issue is listed, read by its key and offered with its key and link, and a change follows", async () => {
  await using world = await openJiraHub();
  const { jira, clock } = world;
  jira.put(
    jiraIssue(1, clock.wallMs() - MINUTE, {
      priority: { id: "1", name: "Highest" },
    }),
    jiraIssue(2, clock.wallMs() - MINUTE, { status: status("done") }),
  );
  await using _running = await started(world);
  await world.pass(() => itemOf(world, 1) !== undefined);

  expect(itemOf(world, 1)).toMatchObject({
    repositoryId: REPO_ID,
    issueKey: "PROJ-1",
    title: "Issue 1",
    workflow: "queued",
    priority: 1,
  });
  expect(
    jira.requests.filter(({ item }) => item === "20001").length,
  ).toBeGreaterThan(0);
  expect(await offeredBy(world)).toEqual([workId(1)]);

  expect(rowOf(world, 1)).toMatchObject({
    issueKey: "PROJ-1",
    url: `${SITE}/browse/PROJ-1`,
  });

  jira.put(jiraIssue(3, clock.wallMs(), { summary: "Added later" }));
  await world.pass(() => itemOf(world, 3)?.title === "Added later", 7 * MINUTE);
  expect(jira.faults).toEqual([]);
  expect(JSON.stringify(world.defects)).not.toContain(JIRA_TOKEN);
});

test("the cursor of the changes moves only after the last page of a pass", async () => {
  await using world = await openJiraHub({ pageSize: 2 });
  const { jira, clock } = world;
  await using _running = await started(world);
  const before = changesOf(world);

  let isBroken = true;
  jira.state.override = ({ query }) =>
    isBroken && query.jql?.includes("AND updated >=") && query.nextPageToken
      ? new Response("{}", { status: 400 })
      : undefined;
  for (let number = 1; number <= 5; number += 1)
    jira.put(
      jiraIssue(number, clock.wallMs() + number, { status: status("done") }),
      jiraIssue(number + 10, clock.wallMs() + number),
    );
  const refusedPages = () =>
    searches(world, "AND updated >=").filter(
      ({ query }) => query.nextPageToken,
    );
  await world.pass(() => refusedPages().length > 0, 7 * MINUTE);
  await world.pass(() => itemOf(world, 15) !== undefined, 7 * MINUTE);
  expect(changesOf(world)?.throughMs).toBeLessThanOrEqual(
    before?.throughMs ?? 0,
  );

  isBroken = false;
  const sinceOf = () => changesOf(world)?.throughMs ?? 0;
  await world.pass(
    () =>
      changesOf(world)?.cursor === null && sinceOf() > (before?.throughMs ?? 0),
    20 * MINUTE,
  );
  expect(itemOf(world, 11)).toBeDefined();
  expect(jira.faults).toEqual([]);
});

test("a change that the search shows late is found by the overlap of the next pass", async () => {
  await using world = await openJiraHub();
  const { jira, clock } = world;
  jira.put(jiraIssue(1, clock.wallMs() - 30 * MINUTE));
  await using _running = await started(world);
  await world.pass(() => itemOf(world, 1) !== undefined);
  // The sweep of open issues stays away, so only the overlap can find it.
  jira.state.override = ({ query }) =>
    query.jql?.endsWith("ORDER BY created ASC, key ASC")
      ? new Response("{}", { status: 400 })
      : undefined;
  const changedMs = (changesOf(world)?.throughMs ?? 0) - 2 * MINUTE;
  jira.put(
    jiraIssue(
      1,
      changedMs,
      {
        status: status("done"),
        resolution: { id: "1", name: "Done" },
        resolutiondate: "2026-12-16T10:00:00.000+0000",
      },
      { indexedMs: clock.wallMs() + MINUTE },
    ),
  );
  await world.pass(() => itemOf(world, 1)?.workflow === "done", 7 * MINUTE);
  expect(searches(world, "AND updated >=").length).toBeGreaterThan(1);
  expect(jira.faults).toEqual([]);
});

test("a change that the search shows after the overlap has passed is found by the sweep of open issues", async () => {
  await using world = await openJiraHub();
  const { jira, clock } = world;
  await using _running = await started(world);
  const changedMs = clock.wallMs() - 40 * MINUTE;
  jira.put(
    jiraIssue(
      1,
      changedMs,
      { summary: "Late" },
      {
        indexedMs: clock.wallMs() + 20 * MINUTE,
      },
    ),
  );
  await world.pass(() => itemOf(world, 1)?.title === "Late", 40 * MINUTE);
  expect(jira.faults).toEqual([]);
});

test("each listing of changes writes its time on the clock of the profile as it is then", async () => {
  await using world = await openJiraHub();
  const { jira, clock } = world;
  jira.state.timeZone = "Asia/Tokyo";
  await using _running = await started(world);
  jira.state.timeZone = "America/New_York";
  const seen = searches(world, "AND updated >=").length;
  jira.put(jiraIssue(1, clock.wallMs(), { status: status("new") }));
  await world.pass(
    () => searches(world, "AND updated >=").length > seen,
    7 * MINUTE,
  );
  const writtenMs = (jql: string | undefined, zone: string) =>
    Temporal.PlainDateTime.from(
      (/updated >= "([^"]+)"/.exec(jql ?? "")?.[1] ?? "").replace(" ", "T"),
    ).toZonedDateTime(zone).epochMilliseconds;
  const all = searches(world, "AND updated >=");
  const first = writtenMs(all[0]?.query.jql, "Asia/Tokyo");
  const last = writtenMs(all.at(-1)?.query.jql, "America/New_York");
  expect(last - first).toBeGreaterThanOrEqual(0);
  expect(last - first).toBeLessThan(15 * MINUTE);
});

for (const reason of [
  "jira-burst-based",
  "jira-quota-global-based",
  "jira-quota-tenant-based",
  "jira-per-issue-on-write",
])
  for (const names of ["Retry-After", "X-RateLimit-Reset"])
    test(`a 429 for ${reason} holds Jira until its ${names}, and Linear goes on`, async () => {
      await using world = await openJiraHub();
      const { jira, clock, linearServer } = world;
      jira.put(jiraIssue(1, clock.wallMs() - MINUTE));
      const endsAtMs = clock.wallMs() + 10 * MINUTE;
      jira.state.override = () =>
        clock.wallMs() < endsAtMs
          ? new Response("{}", {
              status: 429,
              headers: {
                "RateLimit-Reason": reason,
                [names]:
                  names === "Retry-After"
                    ? String(Math.ceil((endsAtMs - clock.wallMs()) / 1000))
                    : Temporal.Instant.fromEpochMilliseconds(
                        endsAtMs,
                      ).toString(),
              },
            })
          : undefined;
      await using _running = world.intake.start();
      await world.pass(() => jira.requests.length > 0);
      const [asked, linearAsked] = [
        jira.requests.length,
        linearServer.requests.length,
      ];
      await world.pass(
        () => linearServer.requests.length > linearAsked,
        9 * MINUTE,
      );
      expect(clock.wallMs()).toBeLessThan(endsAtMs);
      expect(jira.requests.length).toBe(asked);
      expect(degraded(world)).toContain(`jira:${REPO}`);
      expect(degraded(world)).not.toContain(`linear:${REPO}`);
      await world.pass(() => itemOf(world, 1) !== undefined, 20 * MINUTE);
      expect(jira.faults).toEqual([]);
    });

test("a person's dispatch by key offers a Jira issue and writes nothing to Jira", async () => {
  await using world = await openJiraHub();
  const { jira, clock } = world;
  jira.put(
    jiraIssue(1, clock.wallMs() - MINUTE, { labels: [] }),
    jiraIssue(2, clock.wallMs() - MINUTE, {
      labels: [],
      assignee: { accountId: "5b10:someone", displayName: "Someone" },
    }),
  );
  await using _running = await started(world);
  await world.pass(() => itemOf(world, 2) !== undefined);
  const dispatch = dispatchOf(world);
  await expect(dispatch({ key: "PROJ-2" })).rejects.toThrow();
  expect(await dispatch({ key: "PROJ-1" })).toMatchObject({
    workId: workId(1),
    title: "Issue 1",
    linearPickupLabel: undefined,
  });
  // The stand-in refuses everything but the reads it knows.
  expect(jira.faults).toEqual([]);
});

const LATER = "2099-01-01T00:00:00.000Z";
const ENDED = "2026-01-01T00:00:00.000Z";

for (const [name, spoil] of Object.entries({
  "is missing": ({ jiraTokenFile }: World) => rmSync(jiraTokenFile),
  "has ended": ({ jiraTokenFile }: World) =>
    writeFileSync(jiraTokenFile, `${JIRA_TOKEN}\n${ENDED}\n`, { mode: 0o600 }),
  "is refused": ({ jira }: World) => {
    jira.state.token = "another-token";
  },
  "may no longer read the site": ({ jira }: World) => {
    jira.state.override = ({ authorization }) =>
      authorization === `Bearer ${JIRA_TOKEN}`
        ? new Response("{}", { status: 403 })
        : undefined;
  },
}))
  test(`while its token ${name}, Jira shows in the health and offers nothing new, until the file holds a new one`, async () => {
    await using world = await openJiraHub();
    const { jira, clock, jiraTokenFile } = world;
    jira.put(jiraIssue(1, clock.wallMs() - MINUTE));
    await using _running = await started(world);
    await world.pass(() => itemOf(world, 1) !== undefined);
    expect(degraded(world)).not.toContain(`jira:${REPO}`);

    spoil(world);
    await world.pass(
      () => degraded(world).includes(`jira:${REPO}`),
      7 * MINUTE,
    );
    expect(await offeredBy(world)).toEqual([]);

    const renewed = "example-jira-access-token-002";
    jira.state.token = renewed;
    writeFileSync(jiraTokenFile, `${renewed}\n${LATER}\n`, { mode: 0o600 });
    await world.pass(
      () => !degraded(world).includes(`jira:${REPO}`),
      20 * MINUTE,
    );
    expect(await offeredBy(world)).toEqual([workId(1)]);
    // Only Jira's own refusal is logged, once when it begins and once when it ends.
    expect(
      world.credentials.map(({ source, refused }) => ({ source, refused })),
    ).toEqual(
      name === "is refused"
        ? [
            { source: "jira", refused: true },
            { source: "jira", refused: false },
          ]
        : [],
    );
    const told = JSON.stringify([world.defects, world.credentials]);
    expect(told).not.toContain(JIRA_TOKEN);
    expect(told).not.toContain(renewed);
  });

for (const refused of ["/rest/api/3/myself", "/rest/api/3/search/jql"])
  test(`while Jira refuses ${refused}, the answer for one issue offers nothing`, async () => {
    await using world = await openJiraHub();
    const { jira, clock, intake } = world;
    jira.put(
      jiraIssue(1, clock.wallMs() - MINUTE),
      jiraIssue(2, clock.wallMs() - MINUTE, { labels: [] }),
    );
    await using _running = await started(world);
    await world.pass(() => [1, 2].every((number) => itemOf(world, number)));

    jira.state.override = ({ path }) =>
      path === refused ? new Response("{}", { status: 403 }) : undefined;
    await world.pass(
      () => degraded(world).includes(`jira:${REPO}`),
      7 * MINUTE,
    );
    // Jira still says that the issue may start.
    const start = () =>
      intake.issues?.jira?.startOf?.(
        PROJECT_ID,
        "20002",
        AbortSignal.timeout(5_000),
      );
    expect(await start()).toBe("ready");
    const dispatch = dispatchOf(world);
    await expect(dispatch({ key: "PROJ-2" })).rejects.toMatchObject({
      failure: { code: "dependency-unavailable" },
    });
    expect(await offeredBy(world)).toEqual([]);

    jira.state.override = undefined;
    await world.pass(
      () => !degraded(world).includes(`jira:${REPO}`),
      20 * MINUTE,
    );
    expect(await offeredBy(world)).toEqual([workId(1)]);
    expect(jira.faults).toEqual([]);
  });

for (const [name, offer] of Object.entries({
  "the Hub's own pickup": offeredBy,
  "a person's dispatch by key": async (world: World) => {
    await expect(dispatchOf(world)({ key: "PROJ-1" })).rejects.toMatchObject({
      failure: { code: "dependency-unavailable" },
    });
    return (await world.feed.poll(null)).events;
  },
}))
  test(`${name} writes no offer when Jira refuses the token during the last read before it`, async () => {
    await using world = await openJiraHub();
    const { jira, clock, intake } = world;
    jira.put(jiraIssue(1, clock.wallMs() - MINUTE));
    await using _running = await started(world);
    await world.pass(() => itemOf(world, 1) !== undefined);
    const { reader, jira: tracker } = intake.issues ?? {};
    if (!reader || !tracker) throw new HubFixtureError("no Jira source");

    const base = reader.base.bind(reader);
    using read = spyOn(reader, "base");
    let reads = 0;
    read.mockImplementation(async (...asked) => {
      const answer = await base(...asked);
      reads += 1;
      jira.state.override = () => new Response("{}", { status: 401 });
      await tracker.startOf?.(PROJECT_ID, "20001", AbortSignal.timeout(5_000));
      jira.state.override = undefined;
      return answer;
    });
    expect(tracker.isReadable?.()).toBe(true);
    expect(await offer(world)).toEqual([]);
    expect(reads).toBe(1);
  });

test("after a start, the answer for one issue offers nothing before Jira answers a search", async () => {
  await using world = await openJiraHub();
  const { jira, clock, intake } = world;
  jira.put(jiraIssue(1, clock.wallMs() - MINUTE));
  const start = await intake.issues?.jira?.startOf?.(
    PROJECT_ID,
    "20001",
    AbortSignal.timeout(5_000),
  );
  expect(start).toBe("ready");
  expect(intake.issues?.jira?.isReadable?.()).toBe(false);
  await using _running = await started(world);
  expect(intake.issues?.jira?.isReadable?.()).toBe(true);
});

test("an issue that Jira no longer shows is gone, and one it moved to another project is offered no more", async () => {
  await using world = await openJiraHub();
  const { jira, clock } = world;
  jira.put(
    jiraIssue(1, clock.wallMs() - MINUTE),
    jiraIssue(2, clock.wallMs() - MINUTE),
  );
  await using _running = await started(world);
  await world.pass(() => itemOf(world, 2) !== undefined);
  jira.issues.delete("20001");
  jira.put(
    jiraIssue(2, clock.wallMs(), {}, { key: "ELSE-7", projectId: "10009" }),
  );
  // One pass of the sweep reads both again.
  const reads = (id: string) =>
    jira.requests.filter(({ item }) => item === id).length;
  const [first, second] = [reads("20001"), reads("20002")];
  await world.pass(
    () => reads("20001") > first && reads("20002") > second,
    70 * MINUTE,
  );
  await world.pass(() => jira.requests.at(-1)?.item !== "20002", 7 * MINUTE);
  expect(await offeredBy(world)).toEqual([]);
  expect(jira.faults).toEqual([]);
});

test("a Hub that starts without the token file reads its other sources, and Jira once the file is there", async () => {
  await using world = await openJiraHub({ hasToken: false });
  const { jira, clock, jiraTokenFile, linearServer } = world;
  jira.put(jiraIssue(1, clock.wallMs() - MINUTE));
  await using _running = world.intake.start();
  await world.pass(() => linearServer.requests.length > 0, 7 * MINUTE);
  expect(degraded(world)).toContain(`jira:${REPO}`);
  expect(jira.requests).toEqual([]);

  writeFileSync(jiraTokenFile, `${JIRA_TOKEN}\n`, { mode: 0o600 });
  await world.pass(() => itemOf(world, 1) !== undefined, 20 * MINUTE);
  expect(await offeredBy(world)).toEqual([workId(1)]);
});

test("a token that Jira has not taken yet offers nothing, though the one before it was taken", async () => {
  await using world = await openJiraHub();
  const { jira, clock, jiraTokenFile } = world;
  jira.put(jiraIssue(1, clock.wallMs() - MINUTE));
  await using _running = await started(world);
  await world.pass(() => itemOf(world, 1) !== undefined);
  const asked = jira.requests.length;
  writeFileSync(jiraTokenFile, "example-jira-access-token-bad\n");
  expect(await offeredBy(world)).toEqual([]);
  // No offer is prepared on the word of the token before it.
  expect(jira.requests.length).toBe(asked);
});

test("a new token is searched with at once, and one that Jira refuses only once", async () => {
  await using world = await openJiraHub();
  const { jira, clock, jiraTokenFile } = world;
  jira.put(jiraIssue(1, clock.wallMs() - MINUTE));
  await using _running = await started(world);
  await world.pass(() => itemOf(world, 1) !== undefined);
  /** The seconds until `check` holds. */
  async function secondsTo(check: () => boolean) {
    const from = clock.monotonicMs();
    await world.pass(check, 7 * MINUTE);
    return (clock.monotonicMs() - from) / 1_000;
  }
  const isReadable = () => world.intake.issues?.jira?.isReadable?.() === true;
  const profiles = () =>
    jira.requests.filter(({ path }) => path === "/rest/api/3/myself").length;
  const wait = async (ms: number) => {
    const until = clock.monotonicMs() + ms;
    await world.pass(() => clock.monotonicMs() >= until, ms + 1_000);
  };

  // An unchanged token waits for the next search.
  await wait(MINUTE);
  const before = profiles();
  await wait(2 * MINUTE);
  expect(profiles()).toBe(before);

  for (const token of ["example-jira-token-2", "example-jira-token-3"]) {
    jira.state.token = token;
    writeFileSync(jiraTokenFile, `${token}\n`);
    expect(isReadable()).toBe(false);
    expect(await secondsTo(isReadable)).toBeLessThanOrEqual(15);
    await wait(MINUTE);
  }
  expect(await offeredBy(world)).toEqual([workId(1)]);

  const asked = jira.requests.length;
  writeFileSync(jiraTokenFile, "example-jira-token-bad\n");
  await wait(3 * MINUTE);
  expect(jira.requests.length).toBe(asked + 1);
  expect(isReadable()).toBe(false);

  // No file: a listing reports that, and the wait after it does not.
  rmSync(jiraTokenFile);
  const earlier = world.defects.length;
  await world.pass(() => world.defects.length > earlier, 7 * MINUTE);
  await wait(5_000);
  const reported = world.defects.length;
  await wait(4 * MINUTE);
  expect(world.defects.length).toBe(reported);
  writeFileSync(jiraTokenFile, "example-jira-token-3\n", { mode: 0o600 });
  expect(await secondsTo(isReadable)).toBeLessThanOrEqual(15);
  expect(jira.faults).toEqual([]);
});

test("a page without a list of issues ends no search", async () => {
  await using world = await openJiraHub();
  const { jira } = world;
  jira.state.override = ({ query }) =>
    query.jql?.includes("AND updated >=")
      ? Response.json({ issues: null, isLast: true })
      : undefined;
  await using _running = world.intake.start();
  await world.pass(
    () => searches(world, "AND updated >=").length > 1,
    20 * MINUTE,
  );
  expect(changesOf(world)).toBeUndefined();
});

test("a paused search goes on in the time zone it began with", async () => {
  await using world = await openJiraHub({ pageSize: 1 });
  const { jira, clock } = world;
  await using _running = await started(world);
  for (let number = 1; number <= 12; number += 1)
    jira.put(jiraIssue(number, clock.wallMs() + number));
  const changes = () =>
    jira.requests.filter(({ query }) => /AND updated >=/.test(query.jql ?? ""));
  await world.pass(() => Boolean(changesOf(world)?.cursor), 7 * MINUTE);
  const seen = changes().length;
  jira.state.timeZone = "Asia/Tokyo";
  await world.pass(() => changesOf(world)?.cursor === null, 40 * MINUTE);
  const later = changes().slice(seen);
  expect(later.some(({ query }) => query.nextPageToken)).toBe(true);
  // Each later page asks what the first page of its search asked.
  const begun = new Set(
    changes().flatMap(({ query }) => (query.nextPageToken ? [] : query.jql)),
  );
  for (const { query } of later) expect(begun).toContain(query.jql);
  expect(jira.faults).toEqual([]);
});

test("a late change of a closed issue is found by the sweep", async () => {
  await using world = await openJiraHub();
  const { jira, clock } = world;
  jira.put(jiraIssue(1, clock.wallMs() - 60 * MINUTE));
  await using _running = await started(world);
  await world.pass(() => itemOf(world, 1) !== undefined);
  const closed = { status: status("done"), resolutiondate: null };
  jira.put(jiraIssue(1, clock.wallMs(), closed));
  await world.pass(() => itemOf(world, 1)?.workflow === "done", 7 * MINUTE);
  jira.put(
    jiraIssue(
      1,
      clock.wallMs(),
      { ...closed, summary: "Renamed late" },
      { indexedMs: clock.wallMs() + 20 * MINUTE },
    ),
  );
  await world.pass(
    () => itemOf(world, 1)?.title === "Renamed late",
    60 * MINUTE,
  );
  expect(jira.faults).toEqual([]);
});

test("a wait that Jira names beyond its hourly window is tried again after an hour", async () => {
  await using world = await openJiraHub();
  const { jira, clock } = world;
  jira.state.override = () =>
    new Response("{}", { status: 429, headers: { "Retry-After": "7200" } });
  await using _running = world.intake.start();
  await world.pass(() => jira.requests.length > 0);
  const asked = jira.requests.length;
  const heldMs = clock.wallMs();
  await world.pass(() => jira.requests.length > asked, 68 * MINUTE);
  expect(clock.wallMs() - heldMs).toBeGreaterThan(55 * MINUTE);
});

test("Health names both Jira and Linear when one issue of each cannot be read in the same repository", async () => {
  await using world = await openJiraHub();
  const { jira, linearServer, hub, clock } = world;
  jira.put(jiraIssue(1, clock.wallMs() - MINUTE));
  linearServer.issues.set("lin-1", makeIssue("lin-1"));
  const linearTarget = issueTarget(TEAM, "lin-1");
  const jiraTarget = issueTarget(PROJECT_ID, "20001");
  await using _running = await started(world);
  await world.pass(
    () =>
      itemOf(world, 1) !== undefined &&
      hub.hub.sourceItem(LINEAR_PARTITION, linearTarget) !== undefined,
  );
  expect(degraded(world)).toEqual([]);

  expect(
    await hub.hub.recordCoverageGap({
      partition: JIRA_PARTITION,
      target: jiraTarget,
      reason: "budget-exhausted",
      holdUntilAtMs: clock.wallMs() + MINUTE,
      observedAtMs: clock.wallMs(),
    }),
  ).toMatchObject({ ok: true });
  expect(
    await hub.hub.recordCoverageGap({
      partition: LINEAR_PARTITION,
      target: linearTarget,
      reason: "budget-exhausted",
      holdUntilAtMs: clock.wallMs() + MINUTE,
      observedAtMs: clock.wallMs(),
    }),
  ).toMatchObject({ ok: true });

  expect(degraded(world)).toEqual([`jira:${REPO}`, `linear:${REPO}`]);
});
