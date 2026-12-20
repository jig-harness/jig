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
  deliveryOf,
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
  totals,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { accepted, unchanged } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";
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
      // This Hub offered each attempt on an evidence revision of its own.
      evidenceRevision: attempt,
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
  expect(await m.report(ALPHA, result)).toMatchObject(accepted);
  const kept = rows(m, reader);
  m.clock.ms += HOUR;
  expect(await m.report(ALPHA, result)).toMatchObject({ ok: true });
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
  expect(await m.report(ALPHA, disputing)).toMatchObject(accepted);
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

test("upkeep reaches merged charges beyond a full batch of still-open work", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(BOTH);
  for (let n = 0; n < 100; n += 1) {
    const workId = `ahead-${n}`;
    const work = deliveryOf(workId, ALPHA.repositoryId, "c");
    await m.offer(work, 1, [ALPHA.pull]);
    expect(await hub.confirmCharge(confirmedOf(work, claimOf(workId)))).toEqual(
      accepted,
    );
  }
  expect(await hub.confirmCharge(confirmedOf(BETA, claimOf("behind")))).toEqual(
    accepted,
  );
  await land(m, BETA, m.clock.ms);
  await m.settle();
  expect(figures(m, reader, "merged-spend")).toEqual(dollars(1, 1));
});

/** Read an issue whose whole history says that its one pull finishes it. */
const planned = (
  m: MeasuredHub,
  work: Delivery,
  occurredAtMs = m.clock.ms,
  state: object = {},
  {
    coverage = "complete",
    others = [],
  }: {
    coverage?: "complete" | "partial";
    others?: readonly { eventId: string; prNumber: number }[];
  } = {},
) =>
  m.readIssue(work, {
    ...state,
    deliveryHistory: {
      coverage,
      events: [{ eventId: `${work.workId}-scope`, prNumber: 7 }, ...others].map(
        ({ eventId, prNumber }) => ({
          eventId,
          revision: 1,
          occurredAtMs,
          eventKind: "scope" as const,
          criteriaDigest: digest("c"),
          requiredPulls: [{ forgeId: "forge", repo: work.repo, prNumber }],
          actor: "planner",
        }),
      ),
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

const bill = async (
  m: MeasuredHub,
  chargeId: string,
  rest: Partial<Claim> = {},
) =>
  expect(
    await m.hub.confirmCharge(confirmedOf(ALPHA, claimOf(chargeId, rest))),
  ).toEqual(accepted);

/** A Hub whose first work order acts on an issue and names no pull. */
async function issueWork(f: Fixture) {
  const m = await startedHub(f);
  f.db.run("UPDATE attempt SET terminal='completed' WHERE work_id='alpha'");
  await m.startAttempt({ ...ALPHA, leaseId: "c".repeat(32) }, 2, [ALPHA.issue]);
  await planned(m, ALPHA, NOON);
  return { m, reader: await m.grantReader(BOTH) };
}

const CLOSED = { state: "closed", closedAtMs: NOON };

test("spend on an issue reaches its merge long after its scope was set", async () => {
  using f = recoveryFixture();
  const { m, reader } = await issueWork(f);
  using _hub = m.hub;
  await bill(m, "day-1", { amountMicros: 5 * DOLLAR });
  m.clock.ms = NOON + 39 * DAY;
  await m.settle();
  await bill(m, "day-40", {
    amountMicros: 2 * DOLLAR,
    occurredAtMs: m.clock.ms,
  });
  // The pull lands and the issue closes before upkeep runs again.
  await land(m, ALPHA, m.clock.ms);
  await planned(m, ALPHA, NOON, CLOSED);
  await m.settle();
  expect(figures(m, reader, "merged-spend", MONTH_TWO, "month")).toEqual(
    dollars(7, 2),
  );
  // Reading the whole history again counts the scope no second time.
  await planned(m, ALPHA, NOON, CLOSED);
  await m.settle();
  expect(figures(m, reader, "required-pulls")).toEqual([
    { total: 1, count: 1 },
  ]);
});

test("a whole history confirms the scope that a partial one had named", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  f.db.run("UPDATE attempt SET terminal='completed' WHERE work_id='alpha'");
  await m.startAttempt({ ...ALPHA, leaseId: "c".repeat(32) }, 2, [ALPHA.issue]);
  const reader = await m.grantReader(BOTH);
  await bill(m, "one");
  await land(m, ALPHA, NOON);
  await planned(m, ALPHA, NOON, {}, { coverage: "partial" });
  await m.settle();
  expect(figures(m, reader, "merged-spend")).toEqual([WITHHELD]);
  await planned(m, ALPHA, NOON);
  await m.settle();
  expect(figures(m, reader, "merged-spend")).toEqual(dollars(1, 1));
});

test("of two scopes set at one time the same one counts before and after trimming", async () => {
  using f = recoveryFixture();
  const { m, reader } = await issueWork(f);
  using _hub = m.hub;
  // The later name wins a tie, and it asks for a pull that never lands.
  await planned(m, ALPHA, NOON, CLOSED, {
    others: [{ eventId: "z-scope", prNumber: 99 }],
  });
  await land(m, ALPHA, NOON);
  await bill(m, "early");
  await m.settle();
  expect(figures(m, reader, "merged-spend")).toEqual([WITHHELD]);
  m.clock.ms += 40 * DAY;
  await m.settle();
  await bill(m, "late", { occurredAtMs: m.clock.ms });
  expect(figures(m, reader, "merged-spend")).toEqual([WITHHELD]);
});

test("a bill that is repeated before upkeep runs adds to the merge day once", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await bill(m, "old");
  await land(m, ALPHA, NOON);
  m.clock.ms += 40 * DAY;
  await m.settle();
  f.db.run("UPDATE attempt SET terminal='completed' WHERE work_id='alpha'");
  await m.startAttempt({ ...ALPHA, leaseId: "c".repeat(32) }, 2, [ALPHA.issue]);
  const late = { occurredAtMs: m.clock.ms };
  await bill(m, "new", late);
  await planned(m, ALPHA, NOON);
  await bill(m, "new", late);
  const once = dollars(2, 2);
  expect(figures(m, reader, "merged-spend")).toEqual(once);
  await m.settle();
  expect(figures(m, reader, "merged-spend")).toEqual(once);
});

test("a purge takes the charges made before it from the merge, and none made after it", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await bill(m, "before", { amountMicros: 5 * DOLLAR });
  await m.hub.purgeMeasurements({
    repositoryId: ALPHA.repositoryId,
    repoId: ALPHA.repo,
  });
  m.clock.ms += 2 * HOUR;
  await bill(m, "after", {
    amountMicros: 2 * DOLLAR,
    occurredAtMs: m.clock.ms,
  });
  m.clock.ms += DAY;
  await land(m, ALPHA, m.clock.ms);
  await bill(m, "next", { occurredAtMs: m.clock.ms });
  const merged = () => figures(m, reader, "merged-spend", DAY_ONE + DAY, "day");
  expect(merged()).toEqual(dollars(3, 2));
  m.clock.ms += DAY;
  await m.settle();
  expect(merged()).toEqual(dollars(3, 2));
});

test("a late bill adds to the day and the merge of an issue that is long closed", async () => {
  using f = recoveryFixture();
  const { m, reader } = await issueWork(f);
  using _hub = m.hub;
  await bill(m, "first");
  await land(m, ALPHA, NOON + HOUR);
  await planned(m, ALPHA, NOON, CLOSED);
  m.clock.ms = DAY_ONE + 34 * DAY;
  await m.settle();
  expect(f.db.query("SELECT 1 FROM charge").all()).toEqual([]);
  // A bill nobody has seen before, of two charges and in two currencies.
  await bill(m, "late", { amountMicros: 2 * DOLLAR });
  await bill(m, "late-euro", { currency: "EUR" });
  const whole = () => {
    for (const measure of ["confirmed-spend", "merged-spend"] as const)
      for (const [startMs, resolution] of [
        [DAY_ONE, "day"],
        [MONTH_ONE, "month"],
      ] as const) {
        const groups = totals(m, reader, measure, startMs, resolution);
        expect(groups).toMatchObject([
          {
            dimensions: { currency: "EUR" },
            value: { total: DOLLAR, count: 1, denominator: 3 },
          },
          {
            dimensions: { currency: "USD" },
            value: { total: 3 * DOLLAR, count: 2, denominator: 3 },
          },
        ]);
      }
  };
  whole();
  await m.settle();
  whole();
  // A correction to a charge that is gone cannot be worked out.
  await bill(m, "first", { revision: 2, amountMicros: 4 * DOLLAR });
  expect(
    figures(m, reader, "confirmed-spend").find(
      ({ currency }) => currency === "USD",
    ),
  ).toMatchObject({ kind: "withdrawn" });
});

test("a disputed landing gives no merge time, also once it was trimmed", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await land(m, ALPHA, NOON);
  m.clock.ms += HOUR;
  await land(m, ALPHA, NOON + HOUR);
  await bill(m, "one");
  const withheld = async () => {
    await m.settle();
    for (const day of [DAY_ONE, m.clock.ms - (m.clock.ms % DAY)])
      expect(figures(m, reader, "merged-spend", day)).toEqual([WITHHELD]);
  };
  await withheld();
  m.clock.ms += 40 * DAY;
  await withheld();
  expect(
    f.db.query("SELECT 1 FROM observation WHERE source='forge-landed'").all(),
  ).toEqual([]);
  await bill(m, "two", { occurredAtMs: m.clock.ms });
  await withheld();
});

test("a landing that is contradicted after it was trimmed gives no merge time", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await land(m, ALPHA, NOON);
  m.clock.ms += 40 * DAY;
  await m.settle();
  await land(m, ALPHA, NOON + HOUR);
  await bill(m, "one", { occurredAtMs: m.clock.ms });
  expect(figures(m, reader, "merged-spend")).toEqual([WITHHELD]);
});

type Report = Parameters<MeasuredHub["report"]>[1];
const PROPOSAL = { resultKind: "proposal" } as object as Report;
/** A host can leave out which run its report is about. */
const UNNAMED = { runEvidence: undefined } as object as Report;
const LINE = { provider: "anthropic", model: "model-a", stage: "implement" };
const applied = {
  executionMeta: {
    procedure: "implement",
    model: "model-a",
    exitCode: 0,
    durationMs: 60_000,
    appliedContextBundles: [
      {
        bundleId: "rules",
        repoId: ALPHA.repo,
        commitSha: sha("d"),
        digest: digest("5"),
      },
    ],
  },
  learningSignals: [
    {
      signalId: "signal",
      category: "gate" as const,
      targetRef: "packages/hub",
      summaryDigest: digest("6"),
    },
  ],
};

test("a proposal and the last report of its run count its parts once", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const parts = { usage: usageOf(lineOf()), ...applied };
  await m.report(ALPHA, { ...parts, ...PROPOSAL });
  const once = () => {
    expect(figures(m, reader, "input-tokens")).toEqual([
      { ...LINE, total: 100, count: 1 },
    ]);
    expect(figures(m, reader, "applied-bundles")).toEqual([
      { total: 1, count: 1 },
    ]);
    expect(figures(m, reader, "learning-signals")).toEqual([
      { category: "gate", total: 1, count: 1 },
    ]);
  };
  once();
  await m.report(ALPHA, parts);
  once();
});

test("what a proposal stated stands when the last report leaves it out", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(ALPHA, {
    usage: usageOf(lineOf()),
    ...applied,
    ...PROPOSAL,
  });
  await m.report(ALPHA);
  expect(figures(m, reader, "input-tokens")).toEqual([
    { ...LINE, total: 100, count: 1 },
  ]);
  expect(figures(m, reader, "applied-bundles")).toEqual([
    { total: 1, count: 1 },
  ]);
  expect(figures(m, reader, "learning-signals")).toMatchObject([{ total: 1 }]);
});

test("the last report of an unnamed run takes over the stored day of its proposal", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const unnamed = { ...UNNAMED, usage: usageOf(lineOf()) };
  await m.report(ALPHA, { ...unnamed, ...PROPOSAL });
  m.clock.ms += DAY;
  await m.settle();
  expect(figures(m, reader, "input-tokens")).toMatchObject([{ total: 100 }]);
  await m.report(ALPHA, unnamed);
  expect(figures(m, reader, "input-tokens")).toEqual([
    { kind: "absent", missing: 0 },
  ]);
  expect(figures(m, reader, "input-tokens", MONTH_ONE, "month")).toEqual([
    { ...LINE, total: 100, count: 1 },
  ]);
});

test("what a later run or claim rests on is not trimmed before it", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const second = DAY_ONE + DAY;
  await m.report(BETA, {
    usage: usageOf(lineOf({ inputTokens: 150 })),
    runEvidence: runOf("parent", {
      includesChildren: true,
      charges: [claimOf("shared", { revision: 2 })],
    }),
  });
  m.clock.ms += DAY;
  await m.report(ALPHA, {
    usage: usageOf(lineOf()),
    runEvidence: runOf("child", {
      parentRunId: "parent",
      charges: [claimOf("shared", { occurredAtMs: m.clock.ms })],
    }),
  });
  // The Hub was away, and the parent's day has had its 28 days by now.
  m.clock.ms = DAY_ONE + 29 * DAY;
  await m.settle();
  const once = () => {
    expect(figures(m, reader, "input-tokens")).toMatchObject([
      { total: 150, count: 1 },
    ]);
    expect(figures(m, reader, "input-tokens", second)).toEqual([
      { kind: "absent", missing: 0 },
    ]);
    expect(figures(m, reader, "reported-spend", second)).toEqual([
      { kind: "absent", missing: 0 },
    ]);
  };
  once();
  // Something else about the second day arrives late.
  const next = { ...BETA, leaseId: "c".repeat(32) };
  await m.startAttempt(next, 2);
  await m.report(next, {
    attempt: 2,
    completedAtMs: second,
    usage: usageOf(lineOf({ model: "model-b" })),
    runEvidence: runOf("late", {
      charges: [claimOf("other", { occurredAtMs: second, currency: "EUR" })],
    }),
  });
  expect(figures(m, reader, "input-tokens", second)).toEqual([
    { ...LINE, model: "model-b", total: 100, count: 1 },
  ]);
  expect(figures(m, reader, "reported-spend", second)).toMatchObject([
    { currency: "EUR", total: DOLLAR, count: 1 },
  ]);
  // Once all of it has had its time, all of it goes.
  m.clock.ms += DAY;
  await m.settle();
  expect(f.db.query("SELECT 1 FROM observation WHERE p='work'").all()).toEqual(
    [],
  );
});

test("a proposal stays as long as the last report of its run, which may rest on it", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const second = DAY_ONE + DAY;
  await m.report(ALPHA, { usage: usageOf(lineOf()), ...PROPOSAL });
  m.clock.ms += DAY;
  await m.report(ALPHA);
  m.clock.ms = DAY_ONE + 29 * DAY;
  await m.settle();
  await m.report(BETA, {
    completedAtMs: second,
    usage: usageOf(lineOf({ model: "model-b" })),
  });
  expect(figures(m, reader, "input-tokens", second)).toEqual([
    { ...LINE, model: "model-b", total: 100, count: 1 },
  ]);
  expect(figures(m, reader, "input-tokens")).toEqual([
    { ...LINE, total: 100, count: 1 },
  ]);
});

test("a last report that follows its trimmed proposal takes the old day back", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const parts = { usage: usageOf(lineOf()) };
  await m.report(ALPHA, { ...parts, ...PROPOSAL });
  m.clock.ms += 40 * DAY;
  await m.settle();
  await m.report(ALPHA, parts);
  expect(figures(m, reader, "input-tokens")).toEqual([
    { ...LINE, kind: "withdrawn", atMs: m.clock.ms },
  ]);
});

test("the claim that stands for a charge stays while a later one repeats it", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const second = DAY_ONE + DAY;
  const report = (work: Delivery, claim: Claim) =>
    m.report(work, {
      runEvidence: runOf(`${work.workId}-run`, { charges: [claim] }),
    });
  await report(BETA, claimOf("shared", { revision: 2 }));
  await report(ALPHA, claimOf("shared", { occurredAtMs: NOON + DAY }));
  m.clock.ms = DAY_ONE + 29 * DAY;
  await m.settle();
  const late = claimOf("late", { occurredAtMs: second, currency: "EUR" });
  await m.report(BETA, {
    runEvidence: runOf("late-run", { charges: [late] }),
  });
  expect(figures(m, reader, "reported-spend", second)).toEqual([
    { currency: "EUR", stage: "implement", total: DOLLAR, count: 1 },
  ]);
  expect(figures(m, reader, "reported-spend")).toMatchObject([
    { currency: "USD", total: DOLLAR, count: 1 },
  ]);
});
