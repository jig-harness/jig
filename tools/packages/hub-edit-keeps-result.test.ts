// Scope: an issue edited while its agent works (OP-EFF-01): which changes let
// the finished result reach its branch and its draft pull request on the
// running Hub, and which still stop it.
import { expect, test } from "bun:test";
import type { EffectLedger } from "../../packages/dispatcher/src/effects/ledger.ts";
import {
  deliver,
  PARTITION,
  REPO,
  stop,
  TARGET,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import {
  ID as LINEAR_ID,
  openClaimWorld,
  WORK_ID as LINEAR_WORK,
} from "./hub-linear-claim-world.ts";
import type { StandInLinearIssue } from "./hub-linear-e2e-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { PATCH, push, pushed } from "./hub-effects-fixture.ts";
import {
  absentIssue,
  list,
  person,
  refused as denied,
} from "./hub-read-fixture.ts";
import {
  CLOSED,
  edit,
  issueLabels as labels,
  issueRead,
  startedAttempt,
} from "./hub-edited-issue-fixture.ts";

const done = { state: "applied", reported: true };
const refused = { state: "not-started", code: "stale-revision" };

const PASSING: readonly (readonly [string, Record<string, unknown>])[] = [
  ["title", { title: "A clearer title" }],
  ["labels", { labels: labels("ready", "area:docs") }],
  ["priority", { priority: "Low" }],
  ["assignee", { assignees: list([person(502)]) }],
  ["parent", { parent: { number: 3, repository: { databaseId: REPO_ID } } }],
  ["time of change", {}],
];

test.each([
  ...PASSING,
  ["everything at once", Object.assign({}, ...PASSING.map(([, f]) => f))],
])(
  "a changed %s lets the finished result open its draft once",
  async (_, fields) => {
    await using attempt = await startedAttempt();
    await edit(attempt.offers, fields);
    expect(await attempt.push()).toMatchObject(done);
    expect(await attempt.draft()).toMatchObject(done);
    expect(await attempt.draft()).toMatchObject(done);
    expect(attempt.opens()).toBe(1);
  },
);

test("a pickup label whose casing changed still counts as carried", async () => {
  await using attempt = await startedAttempt();
  await edit(attempt.offers, { labels: labels("READY") });
  expect(await attempt.push()).toMatchObject(done);
  expect(await attempt.draft()).toMatchObject(done);
});

test("a dashboard pickup label whose casing changed is still carried", async () => {
  await using attempt = await startedAttempt("from-dashboard");
  await edit(attempt.offers, { labels: labels("ready", "from-dashboard") });
  await edit(attempt.offers, { labels: labels("ready", "FROM-DASHBOARD") });
  expect(await attempt.push()).toMatchObject(done);
  expect(await attempt.draft()).toMatchObject(done);
});

test("a dashboard pickup label seen in another case then taken off withdraws the start", async () => {
  await using attempt = await startedAttempt("from-dashboard");
  await edit(attempt.offers, { labels: labels("ready", "FROM-DASHBOARD") });
  expect(await attempt.push()).toMatchObject(done);
  await edit(attempt.offers, { labels: labels("ready") });
  expect(await attempt.draft()).toMatchObject(refused);
});

test("a dashboard pickup label with a letter outside ASCII is read in any case", async () => {
  await using attempt = await startedAttempt("från-panelen");
  await edit(attempt.offers, { labels: labels("ready", "FRÅN-PANELEN") });
  expect(await attempt.push()).toMatchObject(done);
  await edit(attempt.offers, { labels: labels("ready") });
  expect(await attempt.draft()).toMatchObject(refused);
});

test("moving an issue under another repository's parent keeps its result", async () => {
  await using attempt = await startedAttempt();
  await edit(attempt.offers, {
    parent: { number: 2, repository: { databaseId: REPO_ID + 1 } },
  });
  expect(await attempt.push()).toMatchObject(done);
  expect(await attempt.draft()).toMatchObject(done);
  expect(attempt.opens()).toBe(1);
});

test.each([
  ["closed", CLOSED],
  ["with its pickup label taken off", { labels: labels("area:docs") }],
  ["held by jig:hold", { labels: labels("ready", "jig:hold") }],
  ["held by ci:hold", { labels: labels("ready", "ci:hold") }],
  ["held by JIG:HOLD", { labels: labels("ready", "JIG:HOLD") }],
  ["held by CI:HOLD", { labels: labels("ready", "CI:HOLD") }],
] as const)(
  "an issue %s during the run publishes nothing",
  async (_, fields) => {
    await using attempt = await startedAttempt();
    await edit(attempt.offers, fields);
    expect(await attempt.push()).toMatchObject(refused);
    expect(attempt.opens()).toBe(0);
  },
);

test.each([
  ["another hold label", ["jig:hold", "ops:hold"], false],
  ["no such hold label", ["jig:hold", "ci:hold"], true],
  ["invalid settings", null, false],
] as const)(
  "with %s in its repository's settings, a new ops:hold decides as they say",
  async (_, holds, publishes) => {
    await using attempt = await startedAttempt();
    const { hub, scratch } = attempt.offers;
    await edit(attempt.offers, { labels: labels("ready", "ops:hold") });
    await hub.hub.recordRepoHoldLabels(
      String(REPO_ID),
      holds,
      scratch.clock.now(),
    );
    expect(await attempt.push()).toMatchObject(publishes ? done : refused);
  },
);

test.each([
  ["nothing else", {}],
  ["another title", { title: "A clearer title" }],
] as const)(
  "a label from the dashboard's start that is taken off again with %s stops the result",
  async (_, fields) => {
    await using attempt = await startedAttempt("from-dashboard");
    const { offers } = attempt;
    await edit(offers, { labels: labels("ready", "from-dashboard") });
    expect(await attempt.push()).toMatchObject(done);
    await edit(offers, fields);
    expect(await attempt.draft()).toMatchObject(refused);
    await edit(offers, { labels: labels("ready", "from-dashboard") });
    expect(await attempt.draft()).toMatchObject(done);
    expect(attempt.opens()).toBe(1);
  },
);

test("a hold label put on between the push and the draft stops the draft until it is off", async () => {
  await using attempt = await startedAttempt();
  expect(await attempt.push()).toMatchObject(done);
  await edit(attempt.offers, { labels: labels("ready", "jig:hold") });
  expect(await attempt.draft()).toMatchObject(refused);
  expect(attempt.opens()).toBe(0);
  // Once the label is off again, the same result publishes.
  await edit(attempt.offers, { title: "A clearer title" });
  expect(await attempt.draft()).toMatchObject(done);
  expect(attempt.opens()).toBe(1);
});

test.each([
  ["held", "hold"],
  ["stopped", "stop"],
] as const)("work %s during the run publishes nothing", async (_, action) => {
  await using attempt = await startedAttempt();
  await edit(attempt.offers, { title: "A clearer title" });
  expect((await stop(attempt.offers, WORK_ID, action)).ok).toBe(true);
  expect(await attempt.push()).not.toMatchObject(done);
  expect(attempt.opens()).toBe(0);
});

test.each([
  ["the issue is gone", absentIssue],
  ["the Hub lost its access", denied("access-missing")],
] as const)("a read that says %s stops the result", async (_, answer) => {
  await using attempt = await startedAttempt();
  const { reads } = attempt.offers;
  reads.answer("JigIssue", () => answer);
  await deliver(attempt.offers);
  await reads.refresher.refresh(
    { partition: PARTITION, target: TARGET },
    AbortSignal.timeout(5_000),
  );
  expect(await attempt.push()).not.toMatchObject(done);
  expect(attempt.opens()).toBe(0);
});

test("a read that fails after an edit stops the result until a read succeeds", async () => {
  await using attempt = await startedAttempt();
  const { hub, reads } = attempt.offers;
  await edit(attempt.offers, { title: "A clearer title" });
  // The next read fails: a hold or a close may hide behind it.
  reads.answer("JigIssue", () => denied("quota-wait"));
  const item = { partition: PARTITION, target: TARGET };
  expect(
    await reads.refresher.refreshUnmoved(hub.hub.captureSourceTarget(item)),
  ).toMatchObject({ kind: "unread" });
  expect(await attempt.push()).not.toMatchObject(done);
  await edit(attempt.offers, { title: "A clearer title" });
  expect(await attempt.push()).toMatchObject(done);
});

test("an edited issue whose labels are not all read publishes nothing", async () => {
  await using attempt = await startedAttempt();
  const { reads } = attempt.offers;
  reads.answer("JigIssue", () =>
    issueRead({
      title: "A clearer title",
      updatedAt: "2026-12-16T14:00:00Z",
      labels: list([{ name: "area:docs" }], "more"),
    }),
  );
  await deliver(attempt.offers);
  await reads.refresher.refresh(
    { partition: PARTITION, target: TARGET },
    AbortSignal.timeout(5_000),
  );
  expect(await attempt.push()).not.toMatchObject(done);
  expect(attempt.opens()).toBe(0);
});

test("an edit between the push and the draft opens one draft after the Hub restarts", async () => {
  await using attempt = await startedAttempt();
  const { hub } = attempt.offers;
  expect(await attempt.push()).toMatchObject(done);
  await edit(attempt.offers, { title: "A clearer title" });
  await hub.restart(Number(new URL(hub.pin.hubUrl).port));
  expect(await attempt.push()).toMatchObject(done);
  expect(await attempt.draft()).toMatchObject(done);
  await hub.restart(Number(new URL(hub.pin.hubUrl).port));
  expect(await attempt.draft()).toMatchObject(done);
  expect(attempt.opens()).toBe(1);
});

const PERSON = { id: "user-p", displayName: "A person" };
const TODO = { id: "st-todo", name: "Todo", type: "unstarted" } as const;

test.each([
  ["another title", { title: "A clearer title" }, true],
  ["another priority", { priority: 4 }, true],
  ["another label", { labels: ["ready-for-hub", "docs"] }, true],
  [
    "the pickup label in another case",
    { labels: ["READY-FOR-HUB", "docs"] },
    true,
  ],
  ["no pickup label", { labels: ["docs"] }, false],
  ["a hold label", { labels: ["ready-for-hub", "jig:hold"] }, false],
  [
    "a hold label in another case",
    { labels: ["ready-for-hub", "JIG:HOLD"] },
    false,
  ],
  ["a person as assignee", { assignee: PERSON }, false],
  ["no assignee", { assignee: null }, false],
  ["its old state", { state: TODO }, false],
] satisfies [string, Partial<StandInLinearIssue>, boolean][])(
  "a claimed Linear issue with %s publishes: %#",
  async (_, change, publishes) => {
    await using world = await openClaimWorld();
    const { offer, grant } = await world.host.claimNewest();
    const { linear } = world.host.ports;
    // The host's ledger also carries the publisher's effects.
    const ledger = world.host.ports.ledger as EffectLedger | undefined;
    await linear?.claim(offer, grant, AbortSignal.timeout(20_000));
    await world.pollLinear();
    const { workId, attempt, leaseId, evidenceRevision } = grant;
    const [host] = world.storage.enrollments();
    if (!host || !ledger) throw new Error("The host is not ready");
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    expect(workId).toBe(LINEAR_WORK);
    expect(
      await world.storage.recordWorkResult({
        hostId: host.hostId,
        id: "proposal",
        authorityGeneration: grant.authorityGeneration,
        nowMs,
        result: {
          workId,
          attempt,
          leaseId,
          idempotencyKey: "proposal",
          resultKind: "proposal",
          outcome: "proposed",
          patchDigest: PATCH,
          evidenceRevision,
          completedAtMs: nowMs,
        },
      }),
    ).toMatchObject({ ok: true });
    Object.assign(world.issue, change, {
      updatedAt: "2026-12-20T12:00:00.000Z",
    });
    await world.pollLinear();
    const effect = {
      ...push,
      target: {
        ...push.target,
        repo: REPO,
        branch: `jig/issue-${LINEAR_ID}-1`,
      },
    };
    expect(
      await ledger.perform(grant, effect, async () => ({
        applied: pushed,
      })),
    ).toMatchObject(publishes ? done : refused);
  },
  30_000,
);
