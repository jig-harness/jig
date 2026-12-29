import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import {
  LINEAR_PARTITION,
  makeIssue,
  openLinearHub,
  PICKUP_LABEL,
  TEAM,
  WORKSPACE,
} from "./hub-linear-fixture.ts";

const TEAM_SIZE = 3_000;
const PASS_MS = 300_000;
// The 3,000-issue cases' wall-clock bound comes from their work. Each does at
// most one listing interval of one-second fake-clock steps (PASS_MS / 1,000)
// and a few network settles, the same from 600 to 12,000 seeded issues. That
// work took 3.4-5.4 s with a whole CPU, 12-15 s with a quarter of one and
// 37-48 s with a tenth (systemd CPUQuota); a loaded CI runner took 60.5 s,
// about a twelfth. The bound is the slowest of those runs with a margin of 3.
// A case that outgrows the pinned work must be measured again before the
// bound moves.
const CASE_STEPS = PASS_MS / 1_000;
const CASE_SETTLES = 10;
const CASE_WORK_MS = 60_500;
const CASE_MARGIN = 3;
const CASE_MS = CASE_WORK_MS * CASE_MARGIN;
// Bun's own timeout comes after the case's deadline, so a slow run reports
// how far the listing got instead of only timing out.
const CASE_TIMEOUT_MS = CASE_MS + 30_000;

type LinearHub = Awaited<ReturnType<typeof openLinearHub>>;
const issueId = (index: number) => `iss-${10_000 + index}`;
const item = ({ hub }: LinearHub, id: string) =>
  hub.hub.sourceItem(LINEAR_PARTITION, issueTarget(TEAM, id));
const updatedAt = ({ clock }: LinearHub) =>
  new Date(clock.wallMs()).toISOString();

function seed({ linearServer }: LinearHub, size: number) {
  for (let index = 0; index < size; index += 1) {
    const id = issueId(index);
    linearServer.issues.set(id, makeIssue(id, { labels: [] }));
  }
}

test.each(["during the first listing", "between listing passes"])(
  "offers a newly marked issue %s in a 3,000-issue team",
  async (timing) => {
    const untilMs = performance.now() + CASE_MS;
    let duringListing: (() => void) | undefined;
    await using env = await openLinearHub({
      linearPickupLabel: PICKUP_LABEL,
      pageSize: 50,
      overrideLinear({ operation, variables }) {
        if (
          operation === "JigLinearOpenIssues" &&
          variables.cursor === "page-50"
        ) {
          duringListing?.();
          duringListing = undefined;
        }
        return undefined;
      },
    });
    const { clock, feed, hub, intake, linearServer } = env;
    seed(env, TEAM_SIZE);
    const id = issueId(TEAM_SIZE - 1);
    const mark = () => {
      expect(item(env, id)).toBeUndefined();
      linearServer.issues.set(id, makeIssue(id, { updatedAt: updatedAt(env) }));
    };
    if (timing === "during the first listing") duringListing = mark;

    await using _running = intake.start();
    await env.pass(
      () =>
        linearServer.requests.some(
          ({ operation }) => operation === "JigLinearOpenIssues",
        ),
      undefined,
      { untilMs },
    );
    expect(env.defects).toEqual([]);
    if (timing === "between listing passes") mark();
    else expect(duringListing).toBeUndefined();
    await env.pass(
      () => item(env, id)?.labels.includes(PICKUP_LABEL) === true,
      2 * PASS_MS,
      { untilMs },
    );
    expect(env.work().steps).toBeLessThanOrEqual(CASE_STEPS);
    expect(env.work().settles).toBeLessThanOrEqual(CASE_SETTLES);

    const source = intake.issues;
    if (!source) throw new Error("Missing issues source");
    const evaluation = AbortSignal.timeout(
      Math.max(0, untilMs - performance.now()),
    );
    const next = await createPickups({
      storage: hub.hub,
      clock,
      random: randomBytes,
      source,
      inTurn: (run) => run(),
    }).evaluate(evaluation);
    // An evaluation cut short returns null, and so can one that finished with
    // nothing to do: the aborted signal names the first, and the offer
    // assertion catches the second.
    expect(
      next === null && evaluation.aborted,
      "the pickups evaluation was cut short at the case deadline",
    ).toBe(false);
    expect((await feed.poll(null)).events).toMatchObject([
      {
        kind: "work.offered",
        payload: { workId: `issue:${WORKSPACE}:${TEAM}:${id}` },
      },
    ]);
  },
  CASE_TIMEOUT_MS,
);

/** The listing progress a missed `env.pass` deadline reports. */
async function missedDeadline(env: LinearHub) {
  let message = "";
  try {
    await env.pass(() => false, 1_000);
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain("condition not met after 1000ms");
  const listing = message.slice(message.indexOf("; listing=") + 10);
  return { message, listing: JSON.parse(listing) };
}

test("a missed listing deadline reports how far the listing got", async () => {
  await using env = await openLinearHub({ pageSize: 50 });
  seed(env, 120);
  await using _running = env.intake.start();
  const { listing } = await missedDeadline(env);
  expect(listing).toMatchObject({
    requests: { openIssue: 3 },
    pages: { openIssue: 3 },
    lastOpenCursor: "page-100",
  });
});

test("a passed wall-clock deadline reports how far the listing got", async () => {
  await using env = await openLinearHub({ pageSize: 50 });
  seed(env, 120);
  await using _running = env.intake.start();
  // Let the listing settle first: the deadline also ends a settle.
  await env.pass(() => true);
  let message = "";
  try {
    await env.pass(() => false, 60_000, { untilMs: performance.now() });
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain("wall-clock deadline passed after 0ms");
  expect(message).toContain('"lastOpenCursor":"page-100"');
});

test("a passed wall-clock deadline also ends a network settle that never quiets", async () => {
  const held = Promise.withResolvers<undefined>();
  await using env = await openLinearHub({
    pageSize: 50,
    overrideLinear({ operation, variables }) {
      // A held page keeps a request in flight: the network never quiets.
      if (operation === "JigLinearOpenIssues" && variables.cursor === "page-50")
        return held.promise;
      return undefined;
    },
  });
  seed(env, 120);
  await using _running = env.intake.start();
  let message = "";
  try {
    await env.pass(() => false, 60_000, { untilMs: performance.now() });
  } catch (error) {
    message = String(error);
  }
  held.resolve(undefined);
  expect(message).toContain("wall-clock deadline passed after 0ms");
  // Ended on its first tick, not after the settle's 1,500.
  expect(env.work().ticks).toBeLessThan(100);
});

test("a missed listing deadline counts a failed page as a request, not a page", async () => {
  await using env = await openLinearHub({
    pageSize: 50,
    overrideLinear({ operation, variables }) {
      if (operation === "JigLinearOpenIssues" && variables.cursor === "page-50")
        return Response.json(
          { errors: [{ message: "busy" }] },
          { status: 500 },
        );
      return undefined;
    },
  });
  seed(env, 120);
  await using _running = env.intake.start();
  const { listing } = await missedDeadline(env);
  expect(listing.pages.openIssue).toBe(1);
  expect(listing.requests.openIssue).toBeGreaterThan(1);
  expect(listing.lastOpenCursor).toBeNull();
});

test("a missed listing deadline counts an incomplete page as a request, not a page", async () => {
  await using env = await openLinearHub({
    pageSize: 50,
    overrideLinear({ operation, variables }) {
      // Data without the issues connection: the Hub refuses it as a page.
      if (operation === "JigLinearOpenIssues" && variables.cursor === "page-50")
        return Response.json({
          data: { organization: { id: WORKSPACE }, team: { id: TEAM } },
        });
      return undefined;
    },
  });
  seed(env, 120);
  await using _running = env.intake.start();
  const { listing } = await missedDeadline(env);
  expect(listing.pages.openIssue).toBe(1);
  expect(listing.requests.openIssue).toBeGreaterThan(1);
  expect(listing.lastOpenCursor).toBeNull();
});

test("a missed listing deadline reports a restarted change listing's window, not completion", async () => {
  await using env = await openLinearHub({
    pageSize: 50,
    overrideLinear({ operation, variables }) {
      // An incomplete second page makes the Hub restart the change window.
      if (
        operation === "JigLinearChangedIssues" &&
        variables.cursor === "page-50"
      )
        return Response.json({
          data: { organization: { id: WORKSPACE }, team: { id: TEAM } },
        });
      return undefined;
    },
  });
  for (let index = 0; index < 120; index += 1) {
    const id = issueId(index);
    env.linearServer.issues.set(
      id,
      makeIssue(id, { labels: [], updatedAt: updatedAt(env) }),
    );
  }
  await using _running = env.intake.start();
  const { listing } = await missedDeadline(env);
  expect(listing.savedChanges).toEqual({
    cursor: null,
    sinceMs: expect.any(Number),
    throughMs: listing.savedChanges.sinceMs,
  });
});

test("reports the requested team when the open-issue reply is incomplete", async () => {
  await using env = await openLinearHub({
    overrideLinear({ operation }) {
      if (operation === "JigLinearOpenIssues")
        return Response.json({
          data: { organization: { id: WORKSPACE }, team: { id: TEAM } },
        });
      return undefined;
    },
  });
  await using _running = env.intake.start();
  await env.pass(() =>
    env.linearServer.requests.some(
      ({ operation }) => operation === "JigLinearOpenIssues",
    ),
  );
  expect(env.defects).toEqual([
    {
      stage: "read",
      partition: LINEAR_PARTITION,
      target: { kind: "issues", namespace: TEAM },
      cause: "incomplete-read",
    },
  ]);
});

test("the Linear open listing reconciles relations without an update or a marked issue", async () => {
  await using env = await openLinearHub({ linearPickupLabel: PICKUP_LABEL });
  const { hub, intake, linearServer } = env;
  const id = issueId(0);
  const parent = { id: issueId(1) };
  const blocker = makeIssue(issueId(2));
  const blockers = () =>
    hub.hub.sourceLinks(LINEAR_PARTITION, issueTarget(TEAM, id));
  const assign = (relations: Parameters<typeof makeIssue>[1]) =>
    linearServer.issues.set(id, makeIssue(id, { labels: [], ...relations }));
  assign({});
  await using _running = intake.start();
  await env.pass(() => item(env, id) !== undefined);
  assign({ parent });
  await env.pass(() => item(env, id)?.parentId === parent.id, 2 * PASS_MS);
  expect(blockers()).toEqual([]);

  assign({ parent, blockedBy: [blocker] });
  await env.pass(() => blockers().length === 1, 2 * PASS_MS);
  expect(blockers()).toMatchObject([
    { relation: "blocked-by", peer: { item: issueTarget(TEAM, blocker.id) } },
  ]);

  assign({});
  await env.pass(() => item(env, id)?.parentId === null, 2 * PASS_MS);
  expect(blockers()).toEqual([]);
  expect(
    linearServer.requests.some(
      ({ operation }) => operation === "JigLinearIssue",
    ),
  ).toBe(false);
  expect(env.defects).toEqual([]);
}, 60_000);

test("polling-only background reads leave room for marked issues and changes", async () => {
  const callsPerHour = 30;
  await using env = await openLinearHub({
    callsPerHour,
    linearPickupLabel: PICKUP_LABEL,
    pageSize: 50,
  });
  const { intake, linearServer } = env;
  seed(env, 1_200);
  const background = () =>
    linearServer.requests.filter(
      ({ operation }) =>
        operation === "JigLinearOpenIssues" || operation === "JigLinearIssues",
    );
  await using _running = intake.start();
  await env.pass(() => background().length >= 21);
  expect(background()).toHaveLength(21);
  const id = issueId(1_199);
  expect(item(env, id)).toBeUndefined();
  linearServer.issues.set(id, makeIssue(id, { updatedAt: updatedAt(env) }));
  await env.pass(
    () => item(env, id)?.labels.includes(PICKUP_LABEL) === true,
    PASS_MS,
  );
  expect(background()).toHaveLength(21);

  const closed = issueId(0);
  expect(item(env, closed)?.workflow).toBe("queued");
  linearServer.issues.set(
    closed,
    makeIssue(closed, {
      labels: [],
      state: { name: "Done", type: "completed" },
      completedAt: updatedAt(env),
      updatedAt: updatedAt(env),
    }),
  );
  linearServer.issues.set(
    id,
    makeIssue(id, {
      labels: [],
      title: "Changed after marking",
      updatedAt: updatedAt(env),
    }),
  );
  await env.pass(
    () =>
      item(env, closed)?.workflow === "done" &&
      item(env, id)?.title === "Changed after marking",
    PASS_MS,
  );
  expect(item(env, id)?.labels).toEqual([]);
  expect(background()).toHaveLength(21);
  expect(linearServer.requests.length).toBeLessThanOrEqual(callsPerHour);
  expect(env.defects).toEqual([]);
}, 60_000);

test("a recovered Linear listing resumes its open-issue pages", async () => {
  await using env = await openLinearHub({ pageSize: 50 });
  const { hub, intake, linearServer } = env;
  seed(env, 550);
  {
    await using _running = intake.start();
    await env.pass(() => item(env, issueId(499)) !== undefined);
    expect(item(env, issueId(500))).toBeUndefined();
  }
  await hub.restart();
  const afterRestart = linearServer.requests.length;
  await using _running = env.connectIntake().start();
  await env.pass(() => item(env, issueId(549)) !== undefined);
  const resumed = linearServer.requests
    .slice(afterRestart)
    .filter(({ operation }) => operation === "JigLinearOpenIssues");
  expect(resumed.map(({ variables }) => variables.cursor)).toEqual([
    "page-500",
  ]);
  expect(
    linearServer.requests.some(
      ({ operation }) => operation === "JigLinearIssue",
    ),
  ).toBe(false);
  expect(env.defects).toEqual([]);
}, 60_000);

test("an issue whose listed labels are truncated gets a direct read", async () => {
  await using env = await openLinearHub({ linearPickupLabel: PICKUP_LABEL });
  const { intake, linearServer } = env;
  const id = issueId(0);
  const labels = [
    ...Array.from({ length: 8 }, (_, index) => `label-${index}`),
    PICKUP_LABEL,
  ];
  linearServer.issues.set(id, makeIssue(id, { labels }));
  await using _running = intake.start();
  await env.pass(() => item(env, id)?.labels.includes(PICKUP_LABEL) === true);
  expect(item(env, id)?.labels).toHaveLength(labels.length);
  expect(
    linearServer.requests.find(
      ({ operation }) => operation === "JigLinearIssue",
    ),
  ).toMatchObject({ variables: { issue: id } });
}, 60_000);

test("a listing cannot confirm facts from before a delivery received during the page", async () => {
  const id = issueId(0);
  let deliver: (() => Promise<void>) | undefined;
  await using env = await openLinearHub({
    async overrideLinear({ operation }, answer) {
      if (operation !== "JigLinearOpenIssues" || deliver === undefined)
        return undefined;
      const stale = answer();
      const landed = deliver;
      deliver = undefined;
      await landed();
      return stale;
    },
  });
  const { hub, intake, linearServer } = env;
  linearServer.issues.set(id, makeIssue(id));
  deliver = async () => {
    linearServer.issues.set(id, makeIssue(id, { labels: [] }));
    const recorded = await hub.hub.recordWebhookDelivery({
      partition: LINEAR_PARTITION,
      target: issueTarget(TEAM, id),
      authenticatedIdentity: "delivery-during-listing",
      bodyDigest: `sha256:${"d".repeat(64)}`,
      receivedAtMs: env.clock.wallMs(),
    });
    expect(recorded).toMatchObject({ ok: true, changed: true });
  };

  await using _running = intake.start();
  await env.pass(() => deliver === undefined);
  expect(item(env, id)).toBeUndefined();
  await env.pass(() => item(env, id) !== undefined);
  expect(item(env, id)?.labels).toEqual([]);
  expect(env.defects).toEqual([]);
}, 60_000);
