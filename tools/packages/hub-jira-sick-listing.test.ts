// Scope: single Jira issues that Jira cannot read do not open the site breaker
// or stop the project listing; Health names how many issues could not be read.
import { writeFileSync } from "node:fs";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { startPickups } from "../../packages/hub/src/program/pickups.ts";
import {
  blockedBy,
  CLOUD_ID,
  type JiraRequest,
  openJiraHub,
  OTHER_PROJECT_ID,
  PROJECT_ID,
  status,
} from "./hub-jira-fixture.ts";
import {
  isReadable,
  itemOf,
  meetClocks,
  MINUTE,
  optionsOf,
  put,
  refused,
  SECOND,
  together,
} from "./hub-jira-offers.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import {
  LINEAR_PARTITION,
  makeIssue,
  openLinearHub,
  REPO_ID,
  TEAM,
} from "./hub-linear-fixture.ts";

setDefaultTimeout(180_000);

const URGENT = { priority: { id: "1", name: "Highest" } };
const WELL = [80, 81];
const NEW = 90;
/** The Hub holds a token's end against the clock of the machine. */
const LATER = new Date(Date.now() + 24 * 60 * MINUTE).toISOString();

const numbersTo = (count: number) =>
  Array.from({ length: count }, (_, index) => index + 1);

async function openListingHub(
  prepare: (world: Awaited<ReturnType<typeof openJiraHub>>) => void,
  override?: (
    request: JiraRequest,
  ) => Response | undefined | Promise<Response | undefined>,
) {
  const stack = new AsyncDisposableStack();
  const world = stack.use(await openJiraHub());
  const { jira, clock, hub, intake } = world;
  jira.state.nowMs = clock.wallMs;
  prepare(world);
  if (override) jira.state.override = override;
  stack.use(world.intake.start());

  const limits = stack.use(spyOn(AbortSignal, "timeout"));
  limits.mockImplementation((ms) => {
    const ended = new AbortController();
    void clock.sleep(ms).then(() => ended.abort());
    return ended.signal;
  });

  const beganMs = clock.monotonicMs();
  const seconds = () => (clock.monotonicMs() - beganMs) / SECOND;
  const offeredAt = new Map<number, number>();
  const offerWork = hub.hub.offerWork.bind(hub.hub);
  const offered = stack.use(spyOn(hub.hub, "offerWork"));
  offered.mockImplementation(async (terms) => {
    const answered = await offerWork(terms);
    const number = Number(terms.workId.split(":").at(-1)) - 20_000;
    if (answered.ok && !offeredAt.has(number)) offeredAt.set(number, seconds());
    return answered;
  });

  const loop = startPickups({
    ...optionsOf(world),
    clock,
    onDefect: () => undefined,
  });
  stack.defer(() => loop?.[Symbol.asyncDispose]());

  let breakerOpens = 0;
  let wasOpen = false;
  const checkBreaker = () => {
    const holds = intake
      .sourceHealth([REPO_ID])
      .hubCircuitBreakers.holds.filter(({ scopeId }) =>
        scopeId.includes("jira"),
      );
    const isOpen = holds.length > 0;
    if (isOpen && !wasOpen) breakerOpens += 1;
    wasOpen = isOpen;
  };

  const pass = async (ms: number) => {
    const until = clock.monotonicMs() + ms;
    while (clock.monotonicMs() < until) {
      await clock.advance(Math.min(250, until - clock.monotonicMs()));
      meetClocks(world);
      do await Bun.sleep(2);
      while (world.inFlight() > 0 || hub.hub.isWriting());
      checkBreaker();
    }
  };

  const jiraRead = () =>
    intake
      .sourceHealth([REPO_ID])
      .sourceReads?.find(({ source }) => source === "jira");

  return {
    world,
    pass,
    offeredAt,
    seconds,
    jiraRead,
    breakerOpens: () => breakerOpens,
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

for (const count of [1, 10])
  test(`${count} sick issues during listing do not block healthy offers or new issues, and Health names the count`, async () => {
    const sick = numbersTo(count);
    const sickItems = new Set(sick.map((number) => String(20_000 + number)));
    await using run = await openListingHub(
      (world) => {
        for (const number of sick) put(world, number, URGENT);
        for (const number of WELL) put(world, number);
      },
      ({ item }) => (sickItems.has(item) ? refused(500) : undefined),
    );

    await run.pass(10 * SECOND);
    put(run.world, NEW);
    let seenAt = Infinity;
    while (run.seconds() < 12 * 60) {
      await run.pass(5 * SECOND);
      if (itemOf(run.world, NEW)) seenAt = Math.min(seenAt, run.seconds());
    }

    expect(run.breakerOpens()).toBe(0);
    for (const number of WELL)
      expect(run.offeredAt.get(number) ?? Infinity).toBeLessThanOrEqual(5 * 60);
    expect(seenAt).toBeLessThanOrEqual(10 * 60);
    expect(run.offeredAt.get(NEW) ?? Infinity).toBeLessThanOrEqual(10 * 60);
    for (const number of sick) expect(run.offeredAt.has(number)).toBe(false);

    const health = run.jiraRead();
    expect(health?.state).toBe("ok");
    expect(health?.readAtMs).not.toBeNull();
    expect(health?.reason).toContain(
      `${count} ${count === 1 ? "issue" : "issues"} could not be read`,
    );

    // Healing the sick issues clears the unreadable count in Health.
    run.world.jira.state.override = undefined;
    await run.pass(11 * MINUTE);
    expect(run.jiraRead()).toMatchObject({ state: "ok", reason: null });
    for (const number of sick) expect(itemOf(run.world, number)).toBeDefined();
  });

test("a Jira site that refuses everything still opens the breaker and is left alone", async () => {
  await using run = await openListingHub(
    (world) => {
      for (const number of WELL) put(world, number);
    },
    () => refused(500),
  );
  await run.pass(15 * MINUTE);
  expect(run.breakerOpens()).toBeGreaterThanOrEqual(1);
  expect(run.jiraRead()?.state).toBe("failing");
  expect(run.offeredAt.size).toBe(0);
  // Initial search + retry + bounded recovery probes under backoff, not hammered.
  expect(run.world.jira.requests.length).toBeLessThanOrEqual(20);
});

test("a Jira site that goes down mid-listing opens the breaker on the first issue fault", async () => {
  const many = numbersTo(20);
  let outage = false;
  await using run = await openListingHub(
    (world) => {
      for (const number of many) put(world, number);
    },
    ({ path }) => {
      if (path === "/rest/api/3/search/jql" && !outage) {
        outage = true;
        return undefined;
      }
      return outage ? refused(500) : undefined;
    },
  );
  await run.pass(2 * MINUTE);
  expect(run.breakerOpens()).toBeGreaterThanOrEqual(1);
  expect(run.jiraRead()?.state).toBe("failing");
  const issueCalls = run.world.jira.requests.filter(
    ({ item }) => item !== "",
  ).length;
  // One issue (at most 2 HTTP calls with 1 retry) before the site check trips the breaker.
  expect(issueCalls).toBeLessThanOrEqual(2);
});

test("after a refused token and a new one, the listing comes back within five minutes even with sick issues", async () => {
  const sick = [1, 2];
  const sickItems = new Set(sick.map((number) => String(20_000 + number)));
  await using run = await openListingHub(
    (world) => {
      for (const number of sick) put(world, number, URGENT);
      for (const number of WELL) put(world, number);
    },
    ({ item }) => (sickItems.has(item) ? refused(500) : undefined),
  );

  await run.pass(30 * SECOND);
  expect(isReadable(run.world)).toBe(true);
  expect(run.jiraRead()?.state).toBe("ok");

  // Revoke the current token.
  const renewed = "example-jira-access-token-002";
  run.world.jira.state.token = "revoked-until-replaced";
  await run.pass(6 * MINUTE);
  expect(run.jiraRead()?.state).toBe("refused");
  expect(isReadable(run.world)).toBe(false);

  // Add a fresh healthy issue and write the new token.
  put(run.world, NEW);
  run.world.jira.state.token = renewed;
  writeFileSync(run.world.jiraTokenFile, `${renewed}\n${LATER}\n`, {
    mode: 0o600,
  });
  const replacedAt = run.seconds();
  while (run.seconds() - replacedAt < 5 * 60 + 5) {
    await run.pass(5 * SECOND);
    if (run.jiraRead()?.state === "ok" && isReadable(run.world)) break;
  }

  expect(run.seconds() - replacedAt).toBeLessThanOrEqual(5 * 60 + 5);
  expect(run.jiraRead()?.state).toBe("ok");
  expect(run.jiraRead()?.reason).toContain("2 issues could not be read");
  expect(isReadable(run.world)).toBe(true);
  await run.pass(15 * SECOND);
  expect(run.offeredAt.has(NEW)).toBe(true);
});

test("no issue is offered that Jira showed as closed, moved, blocked or without its label", async () => {
  const sickItems = new Set(["20001", "20002"]);
  await using run = await openListingHub(
    (world) => {
      put(world, 1, URGENT);
      put(world, 2, URGENT);
      // 80: healthy and offerable
      put(world, 80);
      // 82: closed
      put(world, 82, { status: status("done") });
      // 83: moved to another project
      put(world, 83, {}, { projectId: OTHER_PROJECT_ID });
      // 84: blocked by an open blocker (86)
      put(world, 86, { labels: [] });
      put(world, 84, { issuelinks: [blockedBy("20086", "PROJ-86")] });
      // 85: without pickup label
      put(world, 85, { labels: [] });
      // 87: blocked by a sick issue (1)
      put(world, 87, { issuelinks: [blockedBy("20001", "PROJ-1")] });
      // 88: starts open & labelled, then moves to another project right when read
      put(world, 88);
    },
    ({ item, path }) => {
      if (sickItems.has(item)) return refused(500);
      if (path === "/rest/api/3/issue/{issueIdOrKey}" && item === "20088") {
        // Simulate an issue moved to another project between search and read.
        return Response.json({
          id: "20088",
          key: "OTHER-88",
          fields: {
            project: { id: OTHER_PROJECT_ID, key: "OTHER" },
            summary: "Moved",
            status: status("new"),
            resolution: null,
            resolutiondate: null,
            statuscategorychangedate: null,
            issuetype: { id: "10002", name: "Task", subtask: false },
            priority: { id: "3", name: "Medium" },
            labels: ["jig"],
            assignee: null,
            issuelinks: [],
            updated: "2026-12-16T10:00:00.000+0000",
          },
        });
      }
      return undefined;
    },
  );

  await run.pass(6 * MINUTE);
  expect(run.offeredAt.has(80)).toBe(true);
  for (const ineligible of [1, 2, 82, 83, 84, 85, 86, 87, 88])
    expect(run.offeredAt.has(ineligible)).toBe(false);
  expect(PROJECT_ID).toBe("10001");
});

test("a token revoked mid-pass during an issue read recovers within five minutes once replaced", async () => {
  let revokeOnIssue = true;
  const renewed = "example-jira-access-token-003";
  await using run = await openListingHub(
    (world) => {
      put(world, 80);
      put(world, 81);
    },
    ({ path, authorization }) => {
      if (
        revokeOnIssue &&
        path === "/rest/api/3/issue/{issueIdOrKey}" &&
        authorization !== `Bearer ${renewed}`
      ) {
        revokeOnIssue = false;
        run.world.jira.state.token = "revoked-mid-pass";
        return refused(401);
      }
      return undefined;
    },
  );

  await run.pass(30 * SECOND);
  expect(run.jiraRead()?.state).toBe("refused");
  expect(isReadable(run.world)).toBe(false);
  // Mid-pass access refusal stops changes and backfill too (no /myself or second search).
  expect(
    run.world.jira.requests.filter(({ path }) => path === "/rest/api/3/myself"),
  ).toHaveLength(0);
  expect(
    run.world.jira.requests.filter(
      ({ path, query }) =>
        path === "/rest/api/3/search/jql" && query.fields !== "id",
    ),
  ).toHaveLength(1);

  run.world.jira.state.token = renewed;
  writeFileSync(
    run.world.jiraTokenFile,
    `${renewed}
${LATER}
`,
    {
      mode: 0o600,
    },
  );
  const replacedAt = run.seconds();
  while (run.seconds() - replacedAt < 5 * 60 + 5) {
    await run.pass(5 * SECOND);
    if (
      run.jiraRead()?.state === "ok" &&
      run.jiraRead()?.reason === null &&
      run.offeredAt.has(80) &&
      run.offeredAt.has(81)
    )
      break;
  }

  expect(run.seconds() - replacedAt).toBeLessThanOrEqual(5 * 60 + 5);
  expect(run.jiraRead()).toMatchObject({ state: "ok", reason: null });
  expect(run.offeredAt.has(80)).toBe(true);
  expect(run.offeredAt.has(81)).toBe(true);
});

test("a whole-site outage on the last reconciliation read opens the breaker and stops later start checks", async () => {
  await using world = await openJiraHub();
  const { jira, clock, intake } = world;
  const wallBase = clock.wallMs() - clock.monotonicMs();
  const health = () => intake.sourceHealth([REPO_ID]);
  const sourceState = () =>
    health().sourceReads?.find(({ source }) => source === "jira")?.state;
  put(world, 1);
  await using _running = intake.start();
  await world.pass(
    () => itemOf(world, 1) !== undefined && sourceState() === "ok",
  );
  await together(world, 5_000);
  jira.issues.delete("20001");
  let outageAt: number | null = null;
  jira.state.override = ({ item }) => {
    if (outageAt === null && item === "20001") outageAt = clock.monotonicMs();
    return outageAt === null ? undefined : refused(500);
  };
  await world.pass(() => outageAt !== null, 6 * MINUTE);
  await together(world, 5_000);
  const hold = health().hubCircuitBreakers.holds.find(
    ({ scopeId }) => scopeId === `jira-reads.${CLOUD_ID}`,
  );
  expect(hold).toEqual(
    expect.objectContaining({
      scopeId: `jira-reads.${CLOUD_ID}`,
      cause: "server-fault",
    }),
  );
  expect(
    (hold?.heldSinceAtMs ?? Infinity) - wallBase - (outageAt ?? 0),
  ).toBeLessThanOrEqual(2_000);
  const beforeStart = jira.requests.length;
  const startOf = intake.issues?.jira?.startOf;
  expect(startOf).toBeDefined();
  const checked = { done: false };
  const checking = startOf?.(
    "10001",
    "20001",
    new AbortController().signal,
  ).then(() => {
    checked.done = true;
  });
  await world.pass(() => checked.done, 8_000);
  await checking;
  expect(
    jira.requests.slice(beforeStart).filter(({ item }) => item === "20001"),
  ).toHaveLength(0);
});

test("with Jira off, an open Linear issue coverage gap leaves Linear Health unchanged", async () => {
  const env = await openLinearHub();
  try {
    const issue = makeIssue("issue-1");
    env.linearServer.issues.set(issue.id, issue);
    await using _running = env.intake.start();
    await env.pass(
      () =>
        env.hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, issue.id))
          ?.repositoryId === REPO_ID,
      7 * MINUTE,
    );
    expect(
      await env.hub.hub.recordCoverageGap({
        partition: LINEAR_PARTITION,
        target: issueTarget(TEAM, "issue-unread"),
        reason: "server-fault",
        holdUntilAtMs: env.clock.wallMs() + 5 * MINUTE,
        observedAtMs: env.clock.wallMs(),
        sent: true,
      }),
    ).toMatchObject({ ok: true });
    const health = env.intake.sourceHealth([REPO_ID]);
    const linear = health.sourceReads?.find(
      ({ source }) => source === "linear",
    );
    expect(linear).toMatchObject({
      source: "linear",
      state: "ok",
      reason: null,
    });
    expect(
      (health.sourceReads ?? []).filter(({ source }) => source === "jira"),
    ).toEqual([]);
  } finally {
    await env.close();
  }
});
