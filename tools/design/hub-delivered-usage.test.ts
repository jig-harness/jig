// Scope: what a delivered change used, read from Hub storage: one issue picked
// up, its pull request repaired, merged and followed up, joined by the pull
// request the pickup opened. Counts come only from reports that name their run,
// a run reported twice counts once, and a change with an attempt that stated
// less is counted but left out of the figures.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  journalTracker,
  openPull,
  settleLaunch,
} from "./hub-launch-fixture.ts";
import {
  ALPHA,
  BETA,
  deliveryOf,
  HOUR,
  lineOf,
  type MeasuredHub,
  type Delivery,
  NOON,
  runOf,
  startedHub,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";

const merged = (atMs: number, digit: string) => ({
  state: "merged" as const,
  landed: {
    eventId: "merge",
    revision: 1,
    occurredAtMs: atMs,
    beforeSha: sha("b"),
    afterSha: sha(digit),
  },
});

const used = (input: number, output: number, read: number, write: number) =>
  usageOf(
    lineOf({
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: read,
      cacheWriteTokens: write,
    }),
  );

/** A report as a test states it: a proposal, the calls of a newer host, or
 * no run at all, which the fixture's terminal type does not name. */
const asResult = (report: Readonly<Record<string, unknown>>) =>
  report as Parameters<MeasuredHub["report"]>[1];

/** An issue's pickup that opens pull request 7, reported as `report` says. */
async function pickUp(
  m: MeasuredHub,
  nextLink: ReturnType<typeof journalTracker>,
  issue: Delivery,
  on: Delivery,
  digit: string,
  report: Readonly<Record<string, unknown>>,
  { number = 7, startMs = NOON - 4 * HOUR } = {},
) {
  m.clock.ms = startMs;
  await m.startAttempt(issue, 1, [on.issue]);
  await settleLaunch(m, nextLink, {
    workId: issue.workId,
    attempt: 1,
    leaseId: issue.leaseId,
    reservationId: digit.repeat(32),
    invocationId: `${digit.repeat(31)}0`,
    workflow: "pickup",
    startedAtMs: startMs,
    exitedAtMs: startMs + HOUR,
  });
  m.clock.ms = startMs + HOUR;
  expect(
    await m.report(
      issue,
      asResult({
        ...report,
        resultKind: "proposal",
        outcome: "proposed",
        patchDigest: `sha256:${digit.repeat(64)}`,
      }),
    ),
  ).toMatchObject({ ok: true });
  await openPull(m, nextLink, issue, {
    attempt: 1,
    number,
    atMs: startMs + HOUR,
    digit,
  });
  expect(await m.report(issue, asResult(report))).toMatchObject({ ok: true });
}

test("a delivered change is the sum of its attempts by stage, a run counted once", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(
    ["owner/repository", "owner/other"],
    ["health.read"],
  );
  const nextLink = journalTracker();
  await m.readPull(ALPHA);
  await m.readPull(BETA);
  const longAgo = { ...ALPHA, pull: { ...ALPHA.pull, target: '["pull",9]' } };
  await m.readPull(longAgo, { prNumber: 9 });

  // A pickup whose one run its proposal and its end both state.
  const issue = deliveryOf("issue:forge:repository:10", "repository", "c");
  await pickUp(m, nextLink, issue, ALPHA, "7", {
    runEvidence: runOf("run:pickup"),
    usage: { ...used(100, 10, 1_000, 50), modelCalls: 4 },
  });
  // A pickup from a host that names no run, so its input may hold the cache.
  const older = deliveryOf("issue:forge:other:11", "other", "e");
  await pickUp(m, nextLink, older, BETA, "8", {
    runEvidence: undefined,
    usage: used(1, 1, 1, 1),
  });

  // A pickup whose pull request is merged only a month later.
  const late = deliveryOf("issue:forge:repository:12", "repository", "f");
  const lateIssue = {
    ...ALPHA,
    workId: "late",
    issue: { ...ALPHA.issue, target: JSON.stringify(["team", "late"]) },
  };
  await m.readIssue(lateIssue);
  await pickUp(
    m,
    nextLink,
    late,
    lateIssue,
    "6",
    { runEvidence: runOf("run:late"), usage: used(1, 1, 1, 1) },
    { number: 9 },
  );

  // A repair round on the first pull request's own work.
  const pull = deliveryOf("pull:forge:repository:7", "repository", "d");
  m.clock.ms = NOON - 2 * HOUR;
  await m.startAttempt(pull, 1, [ALPHA.pull]);
  await settleLaunch(m, nextLink, {
    workId: pull.workId,
    attempt: 1,
    leaseId: pull.leaseId,
    reservationId: "9".repeat(32),
    invocationId: `${"9".repeat(31)}0`,
    workflow: "ci.repair",
    startedAtMs: NOON - 2 * HOUR,
    exitedAtMs: NOON - HOUR,
  });
  m.clock.ms = NOON - HOUR;
  expect(
    await m.report(
      pull,
      asResult({
        runEvidence: runOf("run:repair"),
        usage: { ...used(20, 5, 500, 0), modelCalls: 2 },
      }),
    ),
  ).toMatchObject({ ok: true });

  // Both merged, and one a person opened, which is no delivered change.
  m.clock.ms = NOON;
  await m.readPull(ALPHA, merged(NOON, "e"));
  await m.readPull(BETA, merged(NOON + HOUR, "d"));
  const byPerson = { ...ALPHA, pull: { ...ALPHA.pull, target: '["pull",8]' } };
  await m.readPull(byPerson, { ...merged(NOON + 2 * HOUR, "f"), prNumber: 8 });
  m.clock.ms = NOON + 3 * HOUR;

  const answer = m.hub.deliveredUsage(reader, 7);
  assert(answer.ok, "expected the read to answer");
  const [first, repair, follow, all] = answer.stages;
  expect(first).toMatchObject({
    stage: "pickup",
    deliveries: 2,
    complete: 1,
    attempts: { median: 1, min: 1, max: 1 },
    inputTokens: { median: 100, min: 100, max: 100 },
    cacheReadTokens: { median: 1_000, min: 1_000, max: 1_000 },
    cacheWriteTokens: { median: 50, min: 50, max: 50 },
    outputTokens: { median: 10, min: 10, max: 10 },
    totalTokens: { median: 1_160, min: 1_160, max: 1_160 },
    modelCalls: { median: 4, min: 4, max: 4 },
    calledChanges: 1,
  });
  expect(repair).toMatchObject({
    stage: "repair",
    deliveries: 1,
    complete: 1,
    totalTokens: { median: 525, min: 525, max: 525 },
    modelCalls: { median: 2, min: 2, max: 2 },
  });
  expect(follow).toEqual({
    stage: "follow-up",
    deliveries: 0,
    complete: 0,
    attempts: null,
    inputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    outputTokens: null,
    totalTokens: null,
    modelCalls: null,
    calledChanges: 0,
  });
  expect(all).toMatchObject({
    stage: "all",
    deliveries: 2,
    complete: 1,
    attempts: { median: 2, min: 2, max: 2 },
    totalTokens: { median: 1_685, min: 1_685, max: 1_685 },
    modelCalls: { median: 6, min: 6, max: 6 },
  });
  expect(answer.recent).toEqual([
    {
      repo: "owner/other",
      prNumber: 7,
      mergedAtMs: NOON + HOUR,
      attempts: 1,
      complete: false,
      totalTokens: null,
    },
    {
      repo: "owner/repository",
      prNumber: 7,
      mergedAtMs: NOON,
      attempts: 2,
      complete: true,
      totalTokens: 1_685,
    },
  ]);
  expect(answer.withheld).toBe(0);
  expect(answer.beyondKept).toBe(0);

  // A reader of the other repository sees only its change.
  const other = await m.grantReader(["owner/other"], ["health.read"]);
  const narrowed = m.hub.deliveredUsage(other, 7);
  assert(narrowed.ok, "expected the narrowed read to answer");
  expect(narrowed.recent.map(({ repo }) => repo)).toEqual(["owner/other"]);
  expect(narrowed.stages.map(({ deliveries }) => deliveries)).toEqual([
    1, 0, 0, 1,
  ]);

  // A week later both are outside the shorter window only.
  m.clock.ms = NOON + 8 * 24 * HOUR;
  const again = await m.grantReader(["owner/repository"], ["health.read"]);
  const later = m.hub.deliveredUsage(again, 7);
  assert(later.ok, "expected the later read to answer");
  expect(later.recent).toEqual([]);
  const fortnight = m.hub.deliveredUsage(again, 14);
  assert(fortnight.ok, "expected the 14-day read to answer");
  expect(fortnight.recent).toHaveLength(1);

  // Merged a month after its pickup, whose counts upkeep may have removed.
  m.clock.ms = NOON + 30 * 24 * HOUR;
  await m.readPull(longAgo, { ...merged(m.clock.ms, "a"), prNumber: 9 });
  const month = await m.grantReader(["owner/repository"], ["health.read"]);
  const aged = m.hub.deliveredUsage(month, 7);
  assert(aged.ok, "expected the read a month later to answer");
  expect(aged.beyondKept).toBe(1);
  expect(aged.recent).toEqual([]);
  expect(aged.stages.map(({ deliveries }) => deliveries)).toEqual([0, 0, 0, 0]);
});
