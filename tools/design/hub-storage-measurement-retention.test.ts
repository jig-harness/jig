// How long measurements live: evidence for 28 days after its day, and only once
// the totals of that day are stored; daily totals for 400 days; monthly totals
// for 24 months. What the Hub has let go of is never counted again.
import { expect, test } from "bun:test";
import type { DeliveryHistory } from "../../packages/protocol/src/contract/entry.ts";
import {
  ALPHA,
  BETA,
  claimOf,
  DAY,
  DAY_ONE,
  type Delivery,
  deliveryOf,
  digest,
  DOLLAR,
  figures,
  HOUR,
  lineOf,
  type MeasuredHub,
  MONTH_ONE,
  NOON,
  rows,
  runOf,
  startedHub,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { approvedBy } from "./hub-storage-read-fixture.ts";
import { accepted } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  imagesOf,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

const BOTH = ["owner/repository", "owner/other"];

const moved = (
  eventId: string,
  occurredAtMs: number,
  state = "Todo",
  revision = 1,
) =>
  ({ eventId, revision, occurredAtMs, eventKind: "workflow", state }) as const;

const complete = (
  ...events: readonly ReturnType<typeof moved>[]
): DeliveryHistory => ({ coverage: "complete", events: [...events] });

const closed = (...events: readonly ReturnType<typeof moved>[]) => ({
  state: "closed",
  closedAtMs: NOON,
  deliveryHistory: complete(...events),
});

const kept = (m: MeasuredHub, reader: Parameters<typeof rows>[1]) =>
  rows(m, reader, ALPHA.issue.partition).filter(
    ({ kind }) => kind === "delivery",
  );

const count = (f: Fixture, table: string, where = "1=1") =>
  f.db
    .query<{ n: number }, []>(
      `SELECT count(*) AS n FROM ${table} WHERE ${where}`,
    )
    .get()?.n;

const summaries = (f: Fixture, resolution: string) =>
  count(f, "period_summary", `resolution='${resolution}'`);

test("evidence goes after 28 days, once its totals are stored, and the totals stay", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.readIssue(ALPHA, closed(moved("entry", NOON)));
  await m.report(ALPHA, {
    usage: usageOf(lineOf()),
    runEvidence: runOf("run", { charges: [claimOf("one")] }),
    learningSignals: [
      {
        signalId: "signal",
        category: "gate",
        targetRef: "packages/hub",
        summaryDigest: digest("6"),
      },
    ],
  });
  const transitions = [{ state: "Todo", total: 1, count: 1 }];

  // The last day on which the evidence of day one is still kept.
  m.clock.ms = DAY_ONE + 29 * DAY - 1;
  await m.settle();
  expect(kept(m, reader)).toHaveLength(1);
  expect(count(f, "token_line")).toBe(1);

  // One millisecond later its 28 days are over.
  m.clock.ms += 1;
  await m.settle();
  expect(kept(m, reader)).toEqual([]);
  expect(rows(m, reader).filter(({ kind }) => kind !== "report")).toEqual([]);
  for (const table of ["token_line", "learning_signal", "applied_bundle"])
    expect(count(f, table)).toBe(0);
  expect(figures(m, reader, "workflow-transitions")).toEqual(transitions);
  expect(figures(m, reader, "input-tokens")).toMatchObject([
    { total: 100, count: 1 },
  ]);
  expect(figures(m, reader, "reported-spend")).toMatchObject([
    { total: DOLLAR },
  ]);

  // The last day of the daily totals, and the last month of the monthly ones.
  m.clock.ms = DAY_ONE + 401 * DAY - 1;
  await m.settle();
  expect(figures(m, reader, "workflow-transitions")).toEqual(transitions);
  m.clock.ms += 1;
  await m.settle();
  expect(summaries(f, "day")).toBe(0);
  // A period that is no longer kept is a gap and not a day without work.
  expect(figures(m, reader, "workflow-transitions")).toEqual([
    { kind: "withheld" },
  ]);
  expect(count(f, "trimmed_evidence")).toBe(0);
  expect(
    figures(m, reader, "workflow-transitions", MONTH_ONE, "month"),
  ).toEqual(transitions);
  m.clock.ms = Temporal.Instant.from("2028-02-01T00:00:00Z").epochMilliseconds;
  m.clock.ms -= 1;
  await m.settle();
  expect(summaries(f, "month")).toBeGreaterThan(0);
  m.clock.ms += 1;
  await m.settle();
  expect(summaries(f, "month")).toBe(0);
  expect(hub.serving()).toBe(true);
});

test("a Hub that was away stores the totals of a day before its evidence goes", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(ALPHA, { usage: usageOf(lineOf()) });
  m.clock.ms = DAY_ONE + 60 * DAY;
  // Upkeep takes one step at a time, so every state between two is checked.
  for (;;) {
    const step = await hub.maintainMeasurements("work");
    expect(step.ok).toBe(true);
    if (!step.ok || !step.changed) break;
    const stored = count(f, "period_summary", "measure='input-tokens'") ?? 0;
    const evidence = count(f, "observation", "p='work'") ?? 0;
    expect(stored > 0 || evidence > 0).toBe(true);
  }
  expect(count(f, "observation", "p='work'")).toBe(0);
  expect(figures(m, reader, "input-tokens")).toMatchObject([{ total: 100 }]);
});

test("a history read again after its events were trimmed counts nothing twice", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const history = closed(
    moved("entry", NOON),
    moved("done", NOON + HOUR, "Done"),
  );
  await m.readIssue(ALPHA, history);
  m.clock.ms = DAY_ONE + 40 * DAY;
  await m.settle();
  expect(kept(m, reader)).toEqual([]);

  await m.readIssue(ALPHA, history);
  expect(kept(m, reader)).toEqual([]);
  expect(
    hub.sourceItem(ALPHA.issue.partition, ALPHA.issue.target)?.historyCoverage,
  ).toBe("complete");
  const both = [
    { state: "Done", total: 1, count: 1 },
    { state: "Todo", total: 1, count: 1 },
  ];
  expect(figures(m, reader, "workflow-transitions")).toEqual(both);
  expect(
    figures(m, reader, "workflow-transitions", MONTH_ONE, "month"),
  ).toEqual(both);

  // An older statement of a trimmed event contradicts what the Hub accepted.
  await m.readIssue(
    ALPHA,
    closed(moved("entry", NOON, "Doing"), moved("done", NOON + HOUR, "Done")),
  );
  expect(
    hub.sourceItem(ALPHA.issue.partition, ALPHA.issue.target)?.historyCoverage,
  ).toBe("unknown");
});

test("a correction to trimmed evidence withdraws its day and its month", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.readIssue(
    ALPHA,
    closed(moved("entry", NOON), moved("next", NOON + DAY, "Doing")),
  );
  await m.readIssue(BETA, closed(moved("other", NOON)));
  m.clock.ms = DAY_ONE + 60 * DAY;
  await m.settle();
  const alpha = await m.grantReader(["owner/repository"]);
  expect(
    figures(m, alpha, "workflow-transitions", MONTH_ONE, "month"),
  ).toHaveLength(2);
  await m.readIssue(
    ALPHA,
    closed(
      moved("entry", NOON, "Backlog", 2),
      moved("next", NOON + DAY, "Doing"),
    ),
  );
  const withdrawn = { kind: "withdrawn", atMs: m.clock.ms };
  expect(figures(m, alpha, "workflow-transitions")).toContainEqual({
    state: "Todo",
    ...withdrawn,
  });
  expect(
    figures(m, alpha, "workflow-transitions", MONTH_ONE, "month"),
  ).toContainEqual({ state: "Doing", ...withdrawn });
  // The next day holds no corrected evidence, and neither does the other work.
  expect(figures(m, alpha, "workflow-transitions", DAY_ONE + DAY)).toEqual([
    { state: "Doing", total: 1, count: 1 },
  ]);
  const beta = await m.grantReader(["owner/other"]);
  expect(figures(m, beta, "workflow-transitions")).toEqual([
    { state: "Todo", total: 1, count: 1 },
  ]);
  expect(reader.grantRevision).toBeLessThan(beta.grantRevision);
});

test("a late event updates stored totals while its day still has its evidence", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.readIssue(ALPHA, { deliveryHistory: complete(moved("entry", NOON)) });
  m.clock.ms = DAY_ONE + 25 * DAY;
  await m.settle();
  await m.readIssue(ALPHA, {
    deliveryHistory: complete(
      moved("entry", NOON + DAY, "Todo", 2),
      moved("late", NOON),
    ),
  });
  expect(figures(m, reader, "workflow-transitions")).toEqual([
    { state: "Todo", total: 1, count: 1 },
  ]);
  expect(figures(m, reader, "workflow-transitions", DAY_ONE + DAY)).toEqual([
    { state: "Todo", total: 1, count: 1 },
  ]);
});

test("a correction long after the day takes its total back and makes it no smaller", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.readIssue(ALPHA, { deliveryHistory: complete(moved("entry", NOON)) });
  // The issue is open, so its history is still here.
  m.clock.ms = DAY_ONE + 40 * DAY;
  await m.settle();
  expect(kept(m, reader)).toHaveLength(1);
  await m.readIssue(ALPHA, {
    deliveryHistory: complete(moved("entry", NOON + DAY, "Todo", 2)),
  });
  const gone = { state: "Todo", kind: "withdrawn", atMs: m.clock.ms };
  expect(figures(m, reader, "workflow-transitions")).toEqual([gone]);
  expect(figures(m, reader, "workflow-transitions", DAY_ONE + DAY)).toEqual([
    { state: "Todo", total: 1, count: 1 },
  ]);
  expect(
    figures(m, reader, "workflow-transitions", MONTH_ONE, "month"),
  ).toEqual([gone]);
});

test("a complete history that leaves out a trimmed event is disputed", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const coverage = () =>
    hub.sourceItem(ALPHA.issue.partition, ALPHA.issue.target)?.historyCoverage;
  const [entry, done] = [
    moved("entry", NOON),
    moved("done", NOON + HOUR, "Done"),
  ];
  await m.readIssue(ALPHA, closed(entry, done));
  m.clock.ms = DAY_ONE + 40 * DAY;
  await m.settle();
  await m.readIssue(ALPHA, closed(done));
  expect(coverage()).toBe("unknown");
  await m.readIssue(ALPHA, closed(entry, done));
  expect(coverage()).toBe("complete");
});

test("an issue counts for the repository it belongs to, also for days before", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  m.clock.ms += 3 * DAY;
  await m.settle();
  // The Hub first sees this issue days after it was moved.
  const late = deliveryOf("late", ALPHA.repositoryId, "d");
  const facts = { deliveryHistory: complete(moved("entry", NOON)) };
  await m.readIssue(late, facts);
  const seen = async (repository: string) =>
    figures(m, await m.grantReader([repository]), "workflow-transitions");
  const once = [{ state: "Todo", total: 1, count: 1 }];
  const nothing = [{ kind: "absent", missing: 0 }];
  expect(await seen("owner/repository")).toEqual(once);
  expect(await seen("owner/other")).toEqual(nothing);
  await m.readIssue({ ...late, repositoryId: BETA.repositoryId }, facts);
  expect(await seen("owner/repository")).toEqual(nothing);
  expect(await seen("owner/other")).toEqual(once);
});

test("an old issue that is read for the first time leaves the totals of others alone", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(["owner/repository"]);
  await m.readIssue(ALPHA, closed(moved("entry", NOON)));
  m.clock.ms += 40 * DAY;
  await m.settle();
  const seen = () =>
    (["day", "month"] as const).map((resolution) =>
      figures(
        m,
        reader,
        "workflow-transitions",
        resolution === "day" ? DAY_ONE : MONTH_ONE,
        resolution,
      ),
    );
  const once = [{ state: "Todo", total: 1, count: 1 }];
  expect(seen()).toEqual([once, once]);
  const late = deliveryOf("late", BETA.repositoryId, "d");
  await m.readIssue(late, { deliveryHistory: complete(moved("old", NOON)) });
  expect(seen()).toEqual([once, once]);
  await m.settle();
  expect(seen()).toEqual([once, once]);
});

test("an issue that is bound late leaves the total of unknown repositories", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(["owner/repository"]);
  const late = deliveryOf("late", ALPHA.repositoryId, "d");
  const facts = { deliveryHistory: complete(moved("entry", NOON)) };
  const seen = () => figures(m, reader, "workflow-transitions");
  await m.readIssue({ ...late, repositoryId: "" }, facts);
  m.clock.ms += 40 * DAY;
  await m.settle();
  expect(seen()).toEqual([{ kind: "withheld" }]);
  await m.readIssue(late, facts);
  expect(seen()).toEqual([{ state: "Todo", total: 1, count: 1 }]);
});

test("an old issue leaves a month alone whose first days are no longer kept", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(["owner/repository"]);
  await m.readIssue(ALPHA, closed(moved("entry", NOON)));
  m.clock.ms += 40 * DAY;
  await m.settle();
  m.clock.ms = DAY_ONE + 396 * DAY;
  await m.settle();
  const late = deliveryOf("late", BETA.repositoryId, "d");
  await m.readIssue(late, {
    deliveryHistory: complete(moved("old", NOON + 10 * DAY)),
  });
  await m.settle();
  expect(
    figures(m, reader, "workflow-transitions", MONTH_ONE, "month"),
  ).toEqual([{ state: "Todo", total: 1, count: 1 }]);
});

async function deleteIssue(
  { hub, clock }: MeasuredHub,
  { issue }: Delivery,
  kept: Delivery,
) {
  const { partition, target } = issue;
  const scan = {
    partition,
    scanBoundaryId: "boundary",
    grantRevision: 1,
    nowMs: clock.ms + 1,
  };
  expect(
    await hub.startInventoryScan({
      ...scan,
      scope: { kind: "issues", namespace: "team" },
    }),
  ).toEqual(accepted);
  expect(
    await hub.recordInventoryPage({
      ...scan,
      pageSeq: 1,
      totalPages: 1,
      complete: true,
      presentIds: [kept.workId],
    }),
  ).toEqual(accepted);
  expect(
    await hub.confirmInventoryDeletion({
      ...scan,
      item: target,
      captured: hub.captureSourceTarget(issue),
      verifiedAtMs: clock.ms + 1,
    }),
  ).toEqual(accepted);
}

test("the history of a deleted issue keeps its repository", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(["owner/repository"]);
  await m.readIssue(ALPHA, { deliveryHistory: complete(moved("a", NOON)) });
  await m.readIssue(BETA, { deliveryHistory: complete(moved("b", NOON)) });
  await deleteIssue(m, BETA, ALPHA);
  const seen = () => figures(m, reader, "workflow-transitions");
  const once = [{ state: "Todo", total: 1, count: 1 }];
  expect(seen()).toEqual(once);
  await hub.purgeMeasurements({
    repositoryId: BETA.repositoryId,
    repoId: BETA.repo,
  });
  m.clock.ms += DAY;
  await m.settle();
  expect(seen()).toEqual(once);
  expect(
    count(
      f,
      "observation",
      `source='tracker-history' AND binding='${BETA.issue.target}'`,
    ),
  ).toBe(0);
});

test("a purge reaches the kept history of an issue that is unbound before upkeep", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  await m.readIssue(BETA, { deliveryHistory: complete(moved("b", NOON)) });
  await deleteIssue(m, BETA, ALPHA);
  expect(
    await hub.purgeMeasurements({
      repositoryId: BETA.repositoryId,
      repoId: BETA.repo,
    }),
  ).toEqual(accepted);

  // A trusted read can first leave a returning issue unbound, then bind it
  // elsewhere before the purge's upkeep pass removes its retained history.
  await m.readIssue({ ...BETA, repositoryId: "" });
  await m.readIssue({ ...BETA, repositoryId: ALPHA.repositoryId });
  await m.settle();

  const seen = async (repository: string) =>
    figures(m, await m.grantReader([repository]), "workflow-transitions");
  expect(await seen("owner/repository")).toEqual([
    { kind: "absent", missing: 0 },
  ]);
  // Nobody can say any more what the purged one had.
  expect(await seen("owner/other")).toEqual([
    { kind: "withdrawn", atMs: m.clock.ms },
  ]);
});

test.each([false, true])(
  "a purge during an unbound interval erases retained history (upkeep before rebinding: %s)",
  async (upkeepBeforeRebinding) => {
    using f = recoveryFixture();
    const m = await startedHub(f);
    using hub = m.hub;
    const history = { deliveryHistory: complete(moved("b", NOON)) };
    await m.readIssue(BETA, history);
    await m.readIssue({ ...BETA, repositoryId: "" });
    expect(
      await hub.purgeMeasurements({
        repositoryId: BETA.repositoryId,
        repoId: BETA.repo,
      }),
    ).toEqual(accepted);
    const remaining = () => count(f, "observation", "source='tracker-history'");
    if (upkeepBeforeRebinding) {
      await m.settle();
      expect(remaining()).toBe(0);
    }
    const rebound = { ...BETA, repositoryId: ALPHA.repositoryId };
    await m.readIssue(rebound, history);
    await m.readIssue(rebound, history);
    expect(remaining()).toBe(0);
    expect(
      figures(m, await m.grantReader([ALPHA.repo]), "workflow-transitions"),
    ).toEqual([{ kind: "absent", missing: 0 }]);
  },
);

/** History that carries the last repository of an unbound or deleted issue. */
const KEPT = "source='tracker-history' AND boundary IS NOT NULL";

/** Read an issue whose transition was counted 40 days ago and delete it. */
async function deletedIssue(
  f: Fixture,
  facts: Parameters<MeasuredHub["readIssue"]>[1] = {
    deliveryHistory: complete(moved("entry", NOON)),
  },
) {
  const m = await startedHub(f);
  await m.readIssue(BETA, facts);
  m.clock.ms += 40 * DAY;
  await m.settle();
  await deleteIssue(m, BETA, ALPHA);
  const seen = async (repository: string, resolution?: "month") =>
    figures(
      m,
      await m.grantReader([repository]),
      "workflow-transitions",
      resolution && MONTH_ONE,
      resolution,
    );
  return { m, facts, seen };
}

test("a deleted issue that returns elsewhere is not counted twice", async () => {
  using f = recoveryFixture();
  const { m, facts, seen } = await deletedIssue(f);
  using _hub = m.hub;
  const once = [{ state: "Todo", total: 1, count: 1 }];
  expect(await seen("owner/other")).toEqual(once);
  await m.readIssue({ ...BETA, repositoryId: ALPHA.repositoryId }, facts);
  await m.settle();
  expect(await seen("owner/repository")).toEqual(once);
  expect(await seen("owner/other")).toMatchObject([{ kind: "withdrawn" }]);
  expect(await seen("owner/other", "month")).toMatchObject([
    { kind: "withdrawn" },
  ]);
});

test("a deleted issue that returns unbound leaves its old repository", async () => {
  using f = recoveryFixture();
  const { m, facts, seen } = await deletedIssue(f);
  using _hub = m.hub;
  await m.readIssue({ ...BETA, repositoryId: "" }, facts);
  await m.settle();
  expect(await seen("owner/other")).toMatchObject([{ kind: "withheld" }]);
  expect(count(f, "observation", KEPT)).toBe(1);
});

test("a deleted issue that returns to its repository changes nothing", async () => {
  using f = recoveryFixture();
  const { m, facts, seen } = await deletedIssue(f, {
    state: "closed",
    closedAtMs: NOON,
    deliveryHistory: {
      coverage: "complete",
      events: [
        // Trimmed by now, unlike the newest scope.
        moved("entry", NOON),
        {
          eventId: "scope",
          revision: 1,
          occurredAtMs: NOON,
          eventKind: "scope",
          criteriaDigest: digest("c"),
          requiredPulls: [{ forgeId: "forge", repo: BETA.repo, prNumber: 7 }],
          actor: "planner",
        },
      ],
    },
  });
  using _hub = m.hub;
  // Only the scope is left of the two: the transition was trimmed.
  expect(count(f, "observation", KEPT)).toBe(1);
  const stored = () =>
    f.db.query("SELECT * FROM period_summary ORDER BY rowid").all();
  const before = stored();
  await m.readIssue(BETA, facts);
  expect(stored()).toEqual(before);
  await m.settle();
  expect(await seen("owner/other")).toEqual([
    { state: "Todo", total: 1, count: 1 },
  ]);
});

test("titles, labels and attempts have no end date, and the log keeps the measurements that left", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  await m.readIssue(ALPHA, {
    ...closed(moved("entry", NOON)),
    title: "Sort the widgets",
    issueLabels: ["ready"],
  });
  await m.report(ALPHA, { usage: usageOf(lineOf({ model: "model-gone" })) });
  const stays = () => [
    count(f, "source_item", "title='Sort the widgets'"),
    count(f, "item_facet", "facet='issue-label' AND value_text='ready'"),
    count(f, "attempt", `work_id='${ALPHA.workId}' AND terminal IS NOT NULL`),
  ];
  expect(stays()).toEqual([1, 1, 1]);
  expect(count(f, "token_line")).toBe(1);

  // Ten years later every total has gone as well.
  m.clock.ms = DAY_ONE + 3_650 * DAY;
  await m.settle();
  expect([count(f, "token_line"), summaries(f, "month")]).toEqual([0, 0]);
  expect(stays()).toEqual([1, 1, 1]);
  // Written once and removed once, and the removal names the whole row.
  const images = await imagesOf(f, hub.fence, "work", ["model-gone"]);
  expect(images.map((image) => JSON.parse(image))).toMatchObject([
    { table_name: "token_line", before_row: null },
    { table_name: "token_line", after_row: null },
  ]);
  expect(hub.serving()).toBe(true);
});

test("the history of an open item and its current report outlive 28 days", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.readIssue(ALPHA, { deliveryHistory: complete(moved("entry", NOON)) });
  await m.readChecks(ALPHA, { test: "passed" });
  m.clock.ms = DAY_ONE + 60 * DAY;
  await m.settle();
  expect(kept(m, reader)).toHaveLength(1);
  expect(
    count(f, "observation", "source='tracker' AND binding LIKE '%alpha%'"),
  ).toBe(1);
  expect(hub.sourceItem(ALPHA.pull.partition, ALPHA.pull.target)).toMatchObject(
    { ciStatus: "passed" },
  );
  // A complete history without the kept event is still found out.
  await m.readIssue(ALPHA, {
    deliveryHistory: complete(moved("other", NOON + DAY, "Doing")),
  });
  expect(
    hub.sourceItem(ALPHA.issue.partition, ALPHA.issue.target)?.historyCoverage,
  ).toBe("unknown");
  await m.readPull(ALPHA);
  expect(hub.sourceItem(ALPHA.pull.partition, ALPHA.pull.target)).toMatchObject(
    { ciStatus: "passed" },
  );
});

test("upkeep removes expired review identities from legacy approval receipts", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reviews = approvedBy(["old"]);
  await m.readPull(ALPHA, { approvalEvidence: reviews });
  // A receipt written before the Hub kept a digest of the reviews.
  f.db.run(
    `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES (?,'approval',?,1,?,?,?)`,
    [
      ALPHA.pull.partition,
      `trusted:${ALPHA.pull.target}`,
      ALPHA.pull.target,
      NOON,
      JSON.stringify({
        version: 1,
        decision: "approved",
        events: reviews.events,
      }),
    ],
  );
  m.clock.ms += DAY;
  await m.readPull(ALPHA, { approvalEvidence: approvedBy(["current"]) });
  const old = () =>
    f.db
      .query<{ body: string }, []>(
        "SELECT body FROM event_record WHERE family='approval' AND revision=1",
      )
      .get();
  const oldReports = () =>
    count(
      f,
      "observation",
      "source='forge' AND json_extract(details,'$.observation.approvalEvidence.events[0].reviewId')='old'",
    );
  m.clock.ms = DAY_ONE + 29 * DAY - 1;
  await m.settle();
  expect(oldReports()).toBe(1);
  expect(old()?.body).toContain("reviewerId");
  m.clock.ms += 1;
  await m.settle();
  expect(oldReports()).toBe(0);
  const kept = old();
  expect(kept && JSON.parse(kept.body)).toEqual({
    version: 1,
    decision: "approved",
    reviewDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
  });
});

test("a check read again is counted once, on the day it was first seen", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const passed = { status: "passed", total: 1, count: 1 };
  await m.readChecks(ALPHA, { test: "running" });
  m.clock.ms += DAY;
  await m.settle();
  expect(figures(m, reader, "check-runs")).toEqual([
    { status: "running", total: 1, count: 1 },
  ]);
  await m.readChecks(ALPHA, { test: "passed" });
  expect(figures(m, reader, "check-runs")).toEqual([passed]);
  expect(figures(m, reader, "check-runs", DAY_ONE + DAY)).toEqual([
    { kind: "absent", missing: 0 },
  ]);
  m.clock.ms = DAY_ONE + 40 * DAY;
  await m.settle();
  await m.readChecks(ALPHA, { test: "passed" });
  await m.settle();
  expect(figures(m, reader, "check-runs")).toEqual([passed]);
  expect(figures(m, reader, "check-runs", DAY_ONE + 40 * DAY)).toEqual([
    { kind: "absent", missing: 0 },
  ]);
});

test("a total too large to be exact is a marked gap", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const huge = claimOf("one", { amountMicros: Number.MAX_SAFE_INTEGER });
  for (const chargeId of ["one", "two"])
    expect(
      await hub.confirmCharge({ ...huge, chargeId, workId: ALPHA.workId }),
    ).toEqual(accepted);
  m.clock.ms += DAY;
  await m.settle();
  expect(figures(m, reader, "confirmed-spend")).toEqual([
    { currency: "USD", kind: "withdrawn", atMs: m.clock.ms },
  ]);
});
