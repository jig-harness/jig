// Scope: the Hub's own pickup reads a Jira issue and its blockers again right
// before it offers the issue, over a real loopback server. Without a usable
// answer, or after any change, there is no offer.
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import {
  createPickups,
  startPickups,
} from "../../packages/hub/src/program/pickups.ts";
import { openHost, request } from "./hub-enrollment-fixture.ts";
import {
  blockedBy,
  jiraIssue,
  type JiraRequest,
  openJiraHub,
  OTHER_PROJECT_ID,
  status,
} from "./hub-jira-fixture.ts";
import {
  isReadable,
  itemOf,
  lost,
  meetClocks,
  MINUTE,
  optionsOf,
  put,
  refused,
  SECOND,
  started,
  together,
  wait,
  type World,
} from "./hub-jira-offers.ts";
import { SCOPE } from "./hub-offers-fixture.ts";

// A busy machine takes longer to answer over the loopback.
setDefaultTimeout(120_000);

type Change = (world: World) => unknown;

const NEW_TOKEN = "example-jira-access-token-002";

const pickupsOf = (world: World) => createPickups(optionsOf(world));

async function offers({ feed }: World): Promise<readonly number[]> {
  const { events } = await feed.poll(null);
  return events.flatMap(({ payload }) =>
    "workId" in payload
      ? Number(payload.workId.split(":").at(-1)) - 20_000
      : [],
  );
}

/** Evaluate the marked issues once, and answer with the issues now offered. */
async function offered(world: World, pickups = pickupsOf(world)) {
  await pickups.evaluate(new AbortController().signal);
  return await offers(world);
}

/** The same while Jira is down: the time of its repeats and limits passes. */
async function offeredWhileDown(world: World, pickups = pickupsOf(world)) {
  let isOver = false;
  const evaluated = offered(world, pickups).finally(() => {
    isOver = true;
  });
  while (!isOver) {
    await world.clock.advance(50);
    await Bun.sleep(5);
  }
  return await evaluated;
}

const kindOf = ({ path, item, query }: JiraRequest) =>
  item || (query.jql?.includes("statusCategory != Done OR") ? "sweep" : path);
const isSearchForChanges = ({ query }: JiraRequest) =>
  /AND updated >= "\d/.test(query.jql ?? "") && !query.jql?.includes(" OR ");
const GONE: Readonly<Record<string, Change>> = {
  closed: (world) => put(world, 1, { status: status("done") }),
  unlabelled: (world) => put(world, 1, { labels: [] }),
  moved: (world) => put(world, 1, {}, { key: "MOVED-1", projectId: "10009" }),
  deleted: ({ jira }) => jira.issues.delete("20001"),
};
const CHANGED: Readonly<Record<string, Change>> = {
  ...GONE,
  "moved to another served project": (world) =>
    put(world, 1, {}, { key: "ELSE-1", projectId: OTHER_PROJECT_ID }),
  assigned: (world) =>
    put(world, 1, { assignee: { accountId: "a-1", displayName: "Ada" } }),
  "in progress": (world) => put(world, 1, { status: status("indeterminate") }),
  "given another label": (world) =>
    put(world, 1, { labels: ["ready-for-hub", "jig:hold"] }),
};

for (const [name, change] of Object.entries(CHANGED))
  test(`an issue that was ${name} since the last listing is not offered`, async () => {
    await using world = await openJiraHub({ hasTwoProjects: true });
    put(world, 1);
    put(world, 2);
    await using _running = await started(world, [1, 2]);
    change(world);
    expect(await offered(world)).toEqual([2]);
    expect(world.jira.faults).toEqual([]);
  });

test("an issue is offered once its blocker closes in a project that the Hub does not serve", async () => {
  await using world = await openJiraHub();
  const longAgo = world.clock.wallMs() - 3 * 24 * 60 * MINUTE;
  const blocked = (category: "new" | "done") =>
    world.jira.put(
      jiraIssue(1, longAgo, {
        issuelinks: [blockedBy("30001", "OUT-1", category)],
      }),
    );
  blocked("new");
  await using _running = await started(world, [1]);
  expect(await offered(world)).toEqual([]);
  // Jira leaves the time of the blocked issue as it was.
  blocked("done");
  await together(world, 11 * MINUTE);
  expect(await offered(world)).toEqual([1]);
  expect(world.jira.faults).toEqual([]);
});

const OUTAGES: Readonly<Record<string, () => Response>> = {
  "a 401": () => refused(401),
  "a 403": () => refused(403),
  "a 429": () => refused(429),
  "a 500": () => refused(500),
  "an empty answer": () => Response.json({}),
  "an answer that breaks off": lost,
};
for (const [name, answer] of Object.entries(OUTAGES))
  test(`${name} to the read before the offer means no offer, and the next try offers what is left`, async () => {
    await using world = await openJiraHub();
    const { jira } = world;
    for (const number of [1, 2, 3, 4, 5]) put(world, number);
    await using _running = await started(world, [1, 2, 3, 4, 5]);
    const pickups = pickupsOf(world);

    jira.state.override = answer;
    expect(await offeredWhileDown(world, pickups)).toEqual([]);
    GONE.closed?.(world);
    put(world, 2, { labels: [] });
    jira.issues.delete("20003");
    put(world, 4, {}, { key: "MOVED-4", projectId: "10009" });
    expect(await offeredWhileDown(world, pickups)).toEqual([]);

    jira.state.override = undefined;
    await world.pass(() => isReadable(world), 20 * MINUTE);
    await wait(world, MINUTE);
    // An open circuit breaker holds Jira for longer than the minute.
    let got = await offered(world, pickups);
    for (let round = 0; round < 20 && got.length === 0; round += 1) {
      await wait(world, MINUTE);
      got = await offered(world, pickups);
    }
    expect(got).toEqual([5]);
  });

test("a read that Jira never answers ends, and means no offer", async () => {
  await using world = await openJiraHub();
  const { jira } = world;
  put(world, 1);
  await using _running = await started(world, [1]);
  const answer = Promise.withResolvers<undefined>();
  let asked = 0;
  jira.state.override = () => {
    asked += 1;
    return answer.promise;
  };
  expect(await offeredWhileDown(world)).toEqual([]);
  expect(asked).toBeGreaterThan(0);
  answer.resolve(undefined);
});

/** Refuse the token for 40 minutes, change the issue in between, renew it. */
async function throughRefusal(world: World, change: Change) {
  world.jira.state.token = "another";
  await wait(world, 20 * MINUTE);
  change(world);
  await wait(world, 20 * MINUTE);
}
function renewToken({ jira, jiraTokenFile }: World) {
  jira.state.token = NEW_TOKEN;
  writeFileSync(jiraTokenFile, `${NEW_TOKEN}\n`, { mode: 0o600 });
}

for (const name of ["moved", "deleted"])
  for (const [sweep, { open, answer }] of Object.entries({
    "fails with 400": { open: 0, answer: () => refused(400) },
    "fails with 500": { open: 0, answer: () => refused(500) },
    "is not through 600 open issues": { open: 600, answer: undefined },
  }))
    test(`after a refusal, an issue ${name} meanwhile is not offered while the sweep ${sweep}`, async () => {
      await using world = await openJiraHub();
      const { jira, clock } = world;
      const early = clock.wallMs() - 99 * MINUTE;
      jira.put(
        ...Array.from({ length: open }, (_, index) =>
          jiraIssue(100 + index, early, { labels: [] }),
        ),
      );
      put(world, 1);
      put(world, 2);
      await using _running = await started(world, [1, 2]);
      await throughRefusal(world, (one) => GONE[name]?.(one));
      jira.state.override = (asked) =>
        kindOf(asked) === "sweep" ? answer?.() : undefined;
      renewToken(world);
      await world.pass(() => isReadable(world), 30 * MINUTE);
      expect(await offered(world)).toEqual([2]);
    });

test("an issue closed during a refusal is not offered after a restart, though no search for changes ever worked before", async () => {
  await using world = await openJiraHub();
  const { jira } = world;
  put(world, 1);
  put(world, 2);
  jira.state.override = (asked) =>
    isSearchForChanges(asked) ? refused(400) : undefined;
  const first = world.intake.start();
  await world.pass(
    () => [1, 2].every((number) => itemOf(world, number)),
    60 * MINUTE,
  );
  await wait(world, 20 * SECOND);
  await throughRefusal(world, (one) => GONE.closed?.(one));
  jira.state.override = (asked) =>
    kindOf(asked) === "sweep" ? refused(400) : undefined;
  renewToken(world);
  await first[Symbol.asyncDispose]();
  world.intake = world.connectIntake();
  await using _running = world.intake.start();
  await world.pass(() => isReadable(world), 90 * MINUTE);
  expect(await offered(world)).toEqual([2]);
});

test("an issue closed during a refusal is not offered though the Hub's clock was once an hour ahead", async () => {
  await using world = await openJiraHub();
  const { jira, clock } = world;
  put(world, 1);
  put(world, 2);
  await using _running = await started(world, [1, 2]);
  await wait(world, 20 * SECOND);
  clock.stepWall(60 * MINUTE);
  await wait(world, 6 * MINUTE);
  clock.stepWall(-60 * MINUTE);
  await throughRefusal(world, (one) => GONE.closed?.(one));
  jira.state.override = (asked) =>
    kindOf(asked) === "sweep" ? refused(400) : undefined;
  renewToken(world);
  await world.pass(() => isReadable(world), 90 * MINUTE);
  expect(await offered(world)).toEqual([2]);
});

const DONE = { labels: [], status: status("done") };
/** Issue 1 waits for issue 6, which was closed. */
async function openBlocked() {
  const world = await openJiraHub();
  put(world, 6, { labels: [] });
  const waits = { issuelinks: [blockedBy("20006", "PROJ-6")] };
  put(world, 1, waits);
  put(world, 2);
  const running = await started(world, [1, 2, 6]);
  put(world, 6, DONE);
  await world.pass(() => itemOf(world, 6)?.workflow === "done", 7 * MINUTE);
  await wait(world, 20 * SECOND);
  return Object.assign(world, { waits, running });
}

for (const [name, answer] of Object.entries({
  "is read": undefined,
  "is refused": () => refused(500),
  "breaks off": lost,
}))
  test(`a blocker that was opened again keeps its issue back when its read ${name}`, async () => {
    await using world = await openBlocked();
    await using _running = world.running;
    put(world, 6, { labels: [] });
    world.jira.state.override = ({ item }) =>
      item === "20006" ? answer?.() : undefined;
    expect(await offeredWhileDown(world)).toEqual([2]);
  });

test("a blocker that only the fresh answer names is read as well", async () => {
  await using world = await openBlocked();
  await using _running = world.running;
  put(world, 7, DONE);
  put(world, 8, { labels: [] });
  await world.pass(() => itemOf(world, 8) !== undefined, 7 * MINUTE);
  put(world, 1, { issuelinks: [blockedBy("20008", "PROJ-8")] });
  expect(await offered(world)).toEqual([2]);
});

/** The requests for single issues since `from`. */
const readsSince = ({ jira }: World, from: number) =>
  jira.requests.slice(from).flatMap(({ item }) => (item ? [item] : []));

test("an offer costs one read of the issue and one of each blocker, also with two free hosts", async () => {
  await using world = await openBlocked();
  await using _running = world.running;
  const { jira, scratch, hub, feed } = world;
  meetClocks(world);
  const second = openHost(scratch, hub, "second");
  await second.join({ ...request, label: "second", scope: SCOPE });
  await feed.poll(null);
  const from = jira.requests.length;
  const pickups = pickupsOf(world);
  await pickups.evaluate(new AbortController().signal);
  expect(readsSince(world, from).toSorted()).toEqual([
    "20001",
    "20002",
    "20006",
  ]);
  // Both are offered now, so nothing is left to read.
  await pickups.evaluate(new AbortController().signal);
  expect(readsSince(world, from)).toHaveLength(3);
});

test("without a free host nothing is read", async () => {
  await using world = await openJiraHub();
  const { jira, hub } = world;
  put(world, 1);
  await using _running = await started(world, [1]);
  const real = hub.hub.hostLoads.bind(hub.hub);
  using loads = spyOn(hub.hub, "hostLoads");
  loads.mockImplementation((hosts) => {
    const now = real(hosts);
    return new Map(
      [...now].map(([host, load]) => [
        host,
        { ...load, waiting: request.totalSlots },
      ]),
    );
  });
  // A host without a report of its room counts as free, so it needs a second.
  const second = openHost(world.scratch, hub, "second");
  await second.join({ ...request, label: "second", scope: SCOPE });
  await world.feed.poll(null);
  const from = jira.requests.length;
  expect(await offered(world)).toEqual([]);
  expect(loads).toHaveBeenCalled();
  expect(readsSince(world, from)).toEqual([]);
  loads.mockRestore();
  expect(await offered(world)).toEqual([1]);
});

test("the Hub's own loop offers only what Jira still shows, and waits longer after each failed read", async () => {
  await using world = await openBlocked();
  await using _running = world.running;
  const { jira, clock } = world;
  put(world, 3);
  await world.pass(() => itemOf(world, 3) !== undefined, 7 * MINUTE);
  put(world, 2, { status: status("done") });
  jira.state.override = ({ item }) =>
    item === "20006" ? Response.json({}) : undefined;
  meetClocks(world);
  const { reader, refresher } = optionsOf(world).source;
  using bases = spyOn(reader, "base");
  using confirms = spyOn(refresher, "confirm");
  let defects = 0;
  await using _pickups = startPickups({
    ...optionsOf(world),
    clock,
    onDefect: () => {
      defects += 1;
    },
  });
  await together(world, 5 * MINUTE);
  expect(await offers(world)).toEqual([3]);
  // The listings of these minutes read the blocker as well.
  const tries = confirms.mock.calls.filter(([{ target }]) =>
    target.includes("20006"),
  );
  // At once, after one minute and after three.
  expect(tries).toHaveLength(3);
  // An issue that waits for its next try asks GitHub for nothing meanwhile.
  expect(bases.mock.calls.length).toBeLessThanOrEqual(8);
  jira.state.override = undefined;
  await together(world, 3 * MINUTE);
  expect((await offers(world)).toSorted()).toEqual([1, 3]);
  expect(defects).toBe(0);
});
