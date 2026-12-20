// What work cost: a charge counts once however often it is reported, it keeps
// its own day, and it counts again in the period of the merge it paid for.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import {
  ALPHA,
  BETA,
  claimOf,
  confirmedOf,
  DAY,
  DAY_ONE,
  type Delivery,
  digest,
  DOLLAR,
  figures,
  HOUR,
  lineOf,
  type MeasuredHub,
  MONTH_ONE,
  MONTH_TWO,
  NOON,
  rowOf,
  rows,
  runOf,
  startedHub,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { accepted, unchanged } from "./hub-storage-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";

const BOTH = ["owner/repository", "owner/other"];
const dollars = (amount: number, count: number) => [
  { currency: "USD", total: amount * DOLLAR, count },
];

/** No charge is confirmed, which says nothing about what was spent. */
const WITHHELD = { kind: "withheld" };

type Claim = ReturnType<typeof claimOf>;

/** Report charges and confirm each one, as a verified bill would. */
async function spend(m: MeasuredHub, work: Delivery, claims: Claim[]) {
  await m.report(work, {
    runEvidence: runOf(`${work.workId}-run`, { charges: claims }),
  });
  for (const claim of claims)
    expect(await m.hub.confirmCharge(confirmedOf(work, claim))).toEqual(
      accepted,
    );
}

const land = (m: MeasuredHub, work: Delivery, occurredAtMs: number) =>
  m.readPull(work, {
    state: "merged",
    landed: {
      eventId: "landed",
      revision: 1,
      occurredAtMs,
      beforeSha: sha("b"),
      afterSha: sha("e"),
    },
  });

test("two attempts cost what they cost, however often they are reported", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const claims = [
    claimOf("charge1", { amountMicros: 2 * DOLLAR }),
    claimOf("charge2"),
  ];
  await spend(m, ALPHA, claims);
  expect(figures(m, reader, "confirmed-spend")).toEqual(dollars(3, 2));
  for (const claim of claims)
    expect(await hub.confirmCharge(confirmedOf(ALPHA, claim))).toEqual(
      unchanged,
    );
  // A parent run repeats the charges of its child under its own report.
  await m.report(BETA, {
    runEvidence: runOf("beta-run", { includesChildren: true, charges: claims }),
  });
  expect(figures(m, reader, "confirmed-spend")).toEqual(dollars(3, 2));
  expect(rows(m, reader).filter(({ kind }) => kind === "claim")).toHaveLength(
    4,
  );
  expect(figures(m, reader, "reported-spend")).toEqual([
    { currency: "USD", stage: "implement", total: 3 * DOLLAR, count: 2 },
  ]);
});

const design = (path: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../design/hub-storage/${path}`, import.meta.url),
      "utf8",
    ),
  );

/** The reports in the worked delivery that name a charge, each for the attempt
 * of this Hub that stands for the one it names. */
function workedReports() {
  const { stream } = design("fixtures/worked-delivery.json");
  return (stream as WorkedStep[]).flatMap(({ fixture, message, set }) => {
    const { payload } =
      message ?? design(`../hub-protocol/fixtures/accepted/${fixture}`);
    const { runEvidence, workId, attempt } = payload;
    if (!runEvidence?.charges) return [];
    const charges: Claim[] =
      set?.["payload.runEvidence.charges"] ?? runEvidence.charges;
    const work =
      workId === "item" ? { ...ALPHA, leaseId: leaseOf(attempt) } : BETA;
    const result = {
      ...payload,
      workId: work.workId,
      leaseId: work.leaseId,
      runEvidence: { ...runEvidence, charges },
    };
    return [{ work, result, charges }];
  });
}

interface WorkedStep {
  readonly fixture?: string;
  readonly message?: { readonly payload: Record<string, never> };
  readonly set?: Readonly<Record<string, Claim[]>>;
}

const leaseOf = (attempt: number) =>
  attempt === 1 ? ALPHA.leaseId : "c".repeat(32);

test("the worked delivery costs three dollars in any order, also twice", async () => {
  const reports = workedReports();
  // Two attempts, one of them redelivered, a correction and a parent's report.
  expect(reports).toHaveLength(5);
  for (const arrivals of [
    [...reports, ...reports],
    [...reports, ...reports].reverse(),
  ]) {
    using f = recoveryFixture();
    const m = await startedHub(f);
    using hub = m.hub;
    f.db.run("UPDATE attempt SET terminal='failed' WHERE work_id='alpha'");
    await m.startAttempt({ ...ALPHA, leaseId: leaseOf(2) }, 2);
    const reader = await m.grantReader(BOTH);
    for (const { work, result, charges } of arrivals) {
      const recorded = await m.report(work, result);
      assert(recorded.ok, "expected the report to be accepted");
      // The ledger of the example attributes both charges to the same item.
      for (const charge of charges) {
        const confirmed = await hub.confirmCharge(confirmedOf(ALPHA, charge));
        assert(confirmed.ok, "expected the charge to be confirmed");
      }
    }
    expect(figures(m, reader, "confirmed-spend", 0)).toEqual(dollars(3, 2));
    expect(figures(m, reader, "reported-spend", 0)).toEqual([
      { currency: "USD", stage: "review", total: 3 * DOLLAR, count: 2 },
    ]);
  }
});

test("a retry on each of two changes is spend of its own", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await spend(m, ALPHA, [
    claimOf("alpha-1", { amountMicros: 3 * DOLLAR }),
    claimOf("alpha-2", { amountMicros: 3 * DOLLAR }),
  ]);
  await spend(m, BETA, [
    claimOf("beta-1", { amountMicros: 3 * DOLLAR }),
    claimOf("beta-2", { amountMicros: 3 * DOLLAR }),
  ]);
  expect(figures(m, reader, "confirmed-spend")).toEqual(dollars(12, 4));
  expect(figures(m, reader, "reported-spend")).toEqual([
    { currency: "USD", stage: "implement", total: 12 * DOLLAR, count: 4 },
  ]);
});

test("a corrected charge changes the totals once, also after they are stored", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const first = claimOf("one", { amountMicros: 5 * DOLLAR });
  await spend(m, ALPHA, [first]);
  m.clock.ms += DAY;
  await m.settle();
  expect(figures(m, reader, "confirmed-spend")).toEqual(dollars(5, 1));
  const corrected = { ...first, revision: 2, amountMicros: 4 * DOLLAR };
  expect(await hub.confirmCharge(confirmedOf(ALPHA, corrected))).toEqual(
    accepted,
  );
  expect(await hub.confirmCharge(confirmedOf(ALPHA, corrected))).toEqual(
    unchanged,
  );
  expect(await hub.confirmCharge(confirmedOf(ALPHA, first))).toEqual(unchanged);
  expect(figures(m, reader, "confirmed-spend")).toEqual(dollars(4, 1));
  expect(
    f.db
      .query(
        "SELECT revision FROM period_summary WHERE measure='confirmed-spend' AND resolution='day'",
      )
      .all(),
  ).toEqual([{ revision: 2 }]);
});

test("a charge whose reports disagree is withheld until a correction", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const charge = confirmedOf(ALPHA, claimOf("one"));
  expect(await hub.confirmCharge(charge)).toEqual(accepted);
  expect(
    await hub.confirmCharge({ ...charge, amountMicros: 2 * DOLLAR }),
  ).toEqual(accepted);
  expect(figures(m, reader, "confirmed-spend")).toEqual([
    { currency: "USD", kind: "withheld" },
  ]);
  expect(await hub.confirmCharge({ ...charge, revision: 2 })).toEqual(accepted);
  expect(figures(m, reader, "confirmed-spend")).toEqual(dollars(1, 1));
});

test("currencies stay apart and an unknown work order is refused", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await spend(m, ALPHA, [
    claimOf("dollars"),
    claimOf("euros", { currency: "EUR" }),
  ]);
  expect(figures(m, reader, "confirmed-spend")).toEqual([
    { currency: "EUR", total: DOLLAR, count: 1 },
    { currency: "USD", total: DOLLAR, count: 1 },
  ]);
  expect(
    await hub.confirmCharge({
      ...confirmedOf(ALPHA, claimOf("lost")),
      workId: "nobody",
    }),
  ).toEqual({ ok: false, code: "not-found" });
});

test("a reported charge is never spend before it is confirmed", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(ALPHA, {
    runEvidence: runOf("run", { charges: [claimOf("one")] }),
  });
  expect(figures(m, reader, "confirmed-spend")).toEqual([WITHHELD]);
  expect(figures(m, reader, "reported-spend")).toEqual([
    { currency: "USD", stage: "implement", total: DOLLAR, count: 1 },
  ]);
});

test("a receipt replayed after a reconnect keeps its first source and time", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const receipt = {
    checkId: "test",
    definitionDigest: digest("1"),
    baseSha: sha("b"),
    headSha: sha("a"),
    treeDigest: digest("2"),
    policyDigest: digest("3"),
    attempt: 1,
    revision: 1,
    outcome: "passed",
    observedAtMs: NOON,
  } as const;
  const result = {
    completedAtMs: NOON,
    usage: usageOf(lineOf()),
    runEvidence: runOf("run", {
      charges: [claimOf("one")],
      verification: [receipt],
    }),
  };
  expect(await m.report(ALPHA, result)).toEqual(accepted);
  const kept = rows(m, reader);
  m.clock.ms += HOUR;
  expect(await m.report(ALPHA, result)).toEqual(unchanged);
  expect(rows(m, reader)).toEqual(kept);
  expect(rowOf(kept, "run").observedAtMs).toBe(NOON);
  expect(figures(m, reader, "input-tokens")).toMatchObject([
    { total: 100, count: 1 },
  ]);

  // The same revision with another outcome settles nothing.
  const disputing = {
    ...result,
    runEvidence: {
      ...result.runEvidence,
      verification: [{ ...receipt, outcome: "failed" as const }],
    },
  };
  expect(await m.report(ALPHA, disputing)).toEqual(accepted);
  const disputed = rowOf(rows(m, reader), "receipt");
  expect(disputed).toMatchObject({
    revision: 1,
    coverage: "unknown",
    details: { receipt: { outcome: "passed" } },
  });
  expect(disputed.details.disputedBy).toBeString();
  expect(figures(m, reader, "verification-receipts")).toEqual([
    { outcome: "passed", kind: "absent", missing: 1 },
  ]);
});

test("a later report that changes a run leaves it disputed", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(ALPHA, { usage: usageOf(lineOf()) });
  await m.report(ALPHA, { usage: usageOf(lineOf({ inputTokens: 999 })) });
  expect(rowOf(rows(m, reader), "run")).toMatchObject({
    revision: 2,
    coverage: "unknown",
  });
  expect(figures(m, reader, "input-tokens")).toEqual([
    { kind: "absent", missing: 1 },
  ]);
});

test("a parent that includes its children is not added to them", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(ALPHA, {
    usage: usageOf(lineOf()),
    runEvidence: runOf("child", {
      parentRunId: "parent",
      charges: [claimOf("child")],
    }),
  });
  m.clock.ms += DAY;
  await m.settle();
  expect(figures(m, reader, "input-tokens")).toMatchObject([{ total: 100 }]);
  await m.report(BETA, {
    completedAtMs: NOON,
    usage: usageOf(lineOf({ inputTokens: 150 })),
    runEvidence: runOf("parent", {
      includesChildren: true,
      charges: [claimOf("parent", { amountMicros: 2 * DOLLAR })],
    }),
  });
  expect(figures(m, reader, "input-tokens")).toMatchObject([
    { total: 150, count: 1 },
  ]);
  expect(figures(m, reader, "reported-spend")).toMatchObject([
    { total: 2 * DOLLAR, count: 1 },
  ]);
});

test("spend on open work moves once to the month of its merge", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const dayForty = DAY_ONE + 39 * DAY;
  await spend(m, ALPHA, [claimOf("day-1", { amountMicros: 5 * DOLLAR })]);
  m.clock.ms = dayForty + 12 * HOUR;
  await m.settle();
  // The evidence of day 1 is gone, and the charge waits for its merge.
  expect(rows(m, reader).filter(({ kind }) => kind === "run")).toEqual([]);
  expect(
    await hub.confirmCharge(
      confirmedOf(
        ALPHA,
        claimOf("day-40", {
          amountMicros: 2 * DOLLAR,
          occurredAtMs: m.clock.ms,
        }),
      ),
    ),
  ).toEqual(accepted);
  expect(figures(m, reader, "merged-spend", MONTH_TWO, "month")).toEqual([
    WITHHELD,
  ]);

  await land(m, ALPHA, m.clock.ms);
  await m.settle();
  const merged = () => figures(m, reader, "merged-spend", MONTH_TWO, "month");
  expect(merged()).toEqual(dollars(7, 2));
  expect(figures(m, reader, "merged-spend", MONTH_ONE, "month")).toEqual([
    WITHHELD,
  ]);
  expect(figures(m, reader, "confirmed-spend", DAY_ONE)).toEqual(dollars(5, 1));
  expect(figures(m, reader, "confirmed-spend", dayForty)).toEqual(
    dollars(2, 1),
  );

  // Another read of the merge, and the end of the month, move nothing again.
  await land(m, ALPHA, m.clock.ms);
  m.clock.ms += 45 * DAY;
  await m.settle();
  expect(merged()).toEqual(dollars(7, 2));
  expect(f.db.query("SELECT count(*) AS n FROM charge").get()).toEqual({
    n: 0,
  });
});

/** Read an issue whose whole history says that its one pull finishes it. */
const planned = (m: MeasuredHub, work: Delivery) =>
  m.readIssue(work, {
    deliveryHistory: {
      coverage: "complete",
      events: [
        {
          eventId: `${work.workId}-scope`,
          revision: 1,
          occurredAtMs: m.clock.ms,
          eventKind: "scope",
          criteriaDigest: digest("c"),
          requiredPulls: [{ forgeId: "forge", repo: work.repo, prNumber: 7 }],
          actor: "planner",
        },
      ],
    },
  });

test("spend stays open until every issue behind it is known to have merged", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  // This work order acts on two issues, and names no pull itself.
  f.db.run("UPDATE attempt SET terminal='completed' WHERE work_id='alpha'");
  const next = { ...ALPHA, leaseId: "c".repeat(32) };
  await m.startAttempt(next, 2, [ALPHA.issue, BETA.issue]);
  expect(await m.hub.confirmCharge(confirmedOf(ALPHA, claimOf("one")))).toEqual(
    accepted,
  );
  await planned(m, ALPHA);
  await land(m, ALPHA, NOON);
  await land(m, BETA, NOON);
  await m.settle();
  // Nobody has said yet which pulls finish the second issue.
  expect(figures(m, reader, "merged-spend")).toEqual([WITHHELD]);
  await planned(m, BETA);
  await m.settle();
  expect(figures(m, reader, "merged-spend")).toEqual(dollars(1, 1));
});
