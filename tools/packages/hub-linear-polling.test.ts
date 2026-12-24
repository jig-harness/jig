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
// The case reads all TEAM_SIZE seeded issues: the inventory scan lists every
// ID and the listing passes settle their facts. A loaded CI runner took
// 60.5 s for that work, so bound the wall timeout by the seeded team (30 s
// setup plus 50 ms per issue) with a wide margin; env.pass still bounds the
// wait by fake-clock steps.
const CASE_MS = 30_000 + TEAM_SIZE * 50;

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
    await env.pass(() =>
      linearServer.requests.some(
        ({ operation }) => operation === "JigLinearOpenIssues",
      ),
    );
    expect(env.defects).toEqual([]);
    if (timing === "between listing passes") mark();
    else expect(duringListing).toBeUndefined();
    await env.pass(
      () => item(env, id)?.labels.includes(PICKUP_LABEL) === true,
      2 * PASS_MS,
    );

    const source = intake.issues;
    if (!source) throw new Error("Missing issues source");
    await createPickups({
      storage: hub.hub,
      clock,
      random: randomBytes,
      source,
      inTurn: (run) => run(),
    }).evaluate(AbortSignal.timeout(5_000));
    expect((await feed.poll(null)).events).toMatchObject([
      {
        kind: "work.offered",
        payload: { workId: `issue:${WORKSPACE}:${TEAM}:${id}` },
      },
    ]);
  },
  CASE_MS,
);

test("a missed listing deadline reports how far the listing got", async () => {
  await using env = await openLinearHub({ pageSize: 50 });
  seed(env, 120);
  await using _running = env.intake.start();
  let message = "";
  try {
    await env.pass(() => false, 1_000);
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain("condition not met after 1000ms");
  expect(message).toContain('"openIssue":3');
  expect(message).toContain('"lastOpenCursor":"page-100"');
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
