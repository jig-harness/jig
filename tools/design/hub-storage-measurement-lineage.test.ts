// What is left of trimmed evidence keeps the run it was about and the run above
// it, so that a run, a claim or a charge reported after its relative was
// trimmed counts nothing twice. A total that cannot be worked out is withdrawn,
// never stored as zero.
import { expect, test } from "bun:test";
import {
  ALPHA,
  BETA,
  claimOf,
  confirmedOf,
  DAY,
  DAY_ONE,
  DOLLAR,
  figures,
  lineOf,
  MONTH_ONE,
  type MeasuredHub,
  runOf,
  startedHub,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { accepted } from "./hub-storage-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";

const BOTH = ["owner/repository", "owner/other"];
const LINE = { provider: "anthropic", model: "model-a", stage: "implement" };
const SPEND = { currency: "USD", stage: "implement" };
const SECOND = DAY_ONE + DAY;
const withdrawn = (m: MeasuredHub) => ({ kind: "withdrawn", atMs: m.clock.ms });

test("a child reported after its parent was trimmed takes the parent's day back", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(BETA, {
    usage: usageOf(lineOf({ inputTokens: 150 })),
    runEvidence: runOf("parent", { includesChildren: true }),
  });
  m.clock.ms += 40 * DAY;
  await m.settle();
  expect(figures(m, reader, "input-tokens")).toEqual([
    { ...LINE, total: 150, count: 1 },
  ]);
  await m.report(ALPHA, {
    completedAtMs: SECOND,
    usage: usageOf(lineOf()),
    runEvidence: runOf("child", { parentRunId: "parent" }),
  });
  // The parent's 150 held the child's 100: the two days together would say 250.
  expect(figures(m, reader, "input-tokens")).toEqual([
    { ...LINE, ...withdrawn(m) },
  ]);
  expect(figures(m, reader, "input-tokens", SECOND)).toEqual([
    { ...LINE, total: 100, count: 1 },
  ]);
  expect(figures(m, reader, "input-tokens", MONTH_ONE, "month")).toEqual([
    { ...LINE, ...withdrawn(m) },
  ]);
});

test("a parent reported after its child was trimmed takes the child's day back", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(ALPHA, {
    usage: usageOf(lineOf()),
    runEvidence: runOf("child", { parentRunId: "parent" }),
  });
  m.clock.ms += 40 * DAY;
  await m.settle();
  await m.report(BETA, {
    completedAtMs: SECOND,
    usage: usageOf(lineOf({ inputTokens: 150 })),
    runEvidence: runOf("parent", { includesChildren: true }),
  });
  expect(figures(m, reader, "input-tokens")).toEqual([
    { ...LINE, ...withdrawn(m) },
  ]);
  expect(figures(m, reader, "input-tokens", SECOND)).toEqual([
    { ...LINE, total: 150, count: 1 },
  ]);
});

test("a parent that leaves its children out takes nothing back", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(ALPHA, {
    usage: usageOf(lineOf()),
    runEvidence: runOf("child", { parentRunId: "parent" }),
  });
  m.clock.ms += 40 * DAY;
  await m.settle();
  await m.report(BETA, {
    completedAtMs: SECOND,
    usage: usageOf(lineOf({ inputTokens: 150 })),
    runEvidence: runOf("parent"),
  });
  expect(figures(m, reader, "input-tokens")).toEqual([
    { ...LINE, total: 100, count: 1 },
  ]);
});

test("a claim of a charge whose other claim was trimmed takes that day back", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(BETA, {
    runEvidence: runOf("beta-run", { charges: [claimOf("shared")] }),
  });
  m.clock.ms += 40 * DAY;
  await m.settle();
  expect(figures(m, reader, "reported-spend")).toEqual([
    { ...SPEND, total: DOLLAR, count: 1 },
  ]);
  await m.report(ALPHA, {
    completedAtMs: SECOND,
    runEvidence: runOf("alpha-run", {
      charges: [claimOf("shared", { occurredAtMs: SECOND })],
    }),
  });
  expect(figures(m, reader, "reported-spend")).toEqual([
    { ...SPEND, ...withdrawn(m) },
  ]);
  expect(figures(m, reader, "reported-spend", SECOND)).toEqual([
    { ...SPEND, total: DOLLAR, count: 1 },
  ]);
});

test("a claim that stands again takes no figures of runs from its old day", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(BETA, {
    usage: usageOf(lineOf()),
    runEvidence: runOf("other", { charges: [claimOf("shared")] }),
  });
  // A later claim of the same charge keeps the first one, but not its run.
  const later = DAY_ONE + 10 * DAY;
  await m.report(ALPHA, {
    ...({ resultKind: "proposal" } as object),
    completedAtMs: later,
    runEvidence: runOf("child", {
      parentRunId: "parent",
      charges: [claimOf("shared", { occurredAtMs: later })],
    }),
  });
  m.clock.ms = DAY_ONE + 30 * DAY;
  await m.settle();
  const spent = () => figures(m, reader, "reported-spend");
  expect(spent()).not.toContainEqual({ ...SPEND, total: DOLLAR, count: 1 });
  await m.report(ALPHA, {
    completedAtMs: later,
    runEvidence: runOf("parent", {
      includesChildren: true,
      charges: [claimOf("own", { occurredAtMs: later })],
    }),
  });
  expect(spent()).toEqual([{ ...SPEND, total: DOLLAR, count: 1 }]);
  expect(figures(m, reader, "input-tokens")).toEqual([
    { ...LINE, total: 100, count: 1 },
  ]);
  expect(figures(m, reader, "reports")).toEqual([
    { outcome: "completed", total: 1, count: 1 },
  ]);
});

test("a child's charge of an old day takes no figures of runs from that day", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  const later = DAY_ONE + 10 * DAY;
  const proposal = { resultKind: "proposal" } as object;
  await m.report(BETA, {
    usage: usageOf(lineOf()),
    runEvidence: runOf("other"),
  });
  // A second attempt, or the first report would stay beside its proposal.
  f.db.run("UPDATE attempt SET terminal='completed' WHERE work_id='beta'");
  const second = { ...BETA, leaseId: "c".repeat(32) };
  await m.startAttempt(second, 2);
  await m.report(second, {
    ...proposal,
    attempt: 2,
    completedAtMs: later,
    runEvidence: runOf("child", {
      parentRunId: "parent",
      charges: [claimOf("shared")],
    }),
  });
  // A later claim of the same charge keeps the one of the first day.
  await m.report(ALPHA, {
    ...proposal,
    completedAtMs: later,
    runEvidence: runOf("another", {
      charges: [claimOf("shared", { occurredAtMs: later })],
    }),
  });
  m.clock.ms = DAY_ONE + 30 * DAY;
  await m.settle();
  await m.report(ALPHA, {
    completedAtMs: later,
    runEvidence: runOf("parent", { includesChildren: true }),
  });
  expect(figures(m, reader, "input-tokens")).toEqual([
    { ...LINE, total: 100, count: 1 },
  ]);
  expect(figures(m, reader, "reports")).toEqual([
    { outcome: "completed", total: 1, count: 1 },
  ]);
});

test("a child's claim after its parent's claim was trimmed takes the parent's day back", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(BETA, {
    runEvidence: runOf("parent", {
      includesChildren: true,
      charges: [claimOf("parent", { amountMicros: 2 * DOLLAR })],
    }),
  });
  m.clock.ms += 40 * DAY;
  await m.settle();
  await m.report(ALPHA, {
    completedAtMs: SECOND,
    runEvidence: runOf("child", {
      parentRunId: "parent",
      charges: [claimOf("child", { occurredAtMs: SECOND })],
    }),
  });
  expect(figures(m, reader, "reported-spend")).toEqual([
    { ...SPEND, ...withdrawn(m) },
  ]);
  expect(figures(m, reader, "reported-spend", SECOND)).toEqual([
    { ...SPEND, total: DOLLAR, count: 1 },
  ]);
});

test("the days of evidence trimmed without its lineage are withdrawn once", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(BETA, {
    usage: usageOf(lineOf({ inputTokens: 150 })),
    runEvidence: runOf("parent", { includesChildren: true }),
  });
  m.clock.ms += 40 * DAY;
  await m.settle();
  // What a Hub before schema 10 trimmed names no run.
  f.db.run("UPDATE trimmed_evidence SET lineage=NULL");
  await m.settle();
  expect(figures(m, reader, "input-tokens")).toEqual([
    { ...LINE, ...withdrawn(m) },
  ]);
  expect(
    f.db
      .query("SELECT count(*) AS n FROM trimmed_evidence WHERE lineage IS NULL")
      .get(),
  ).toEqual({ n: 0 });
  // The withdrawal stays, and nothing is withdrawn again.
  const at = m.clock.ms;
  m.clock.ms += DAY;
  await m.settle();
  expect(figures(m, reader, "input-tokens")).toEqual([
    { ...LINE, kind: "withdrawn", atMs: at },
  ]);
});

test("charge upkeep moves a bounded number of charges in one decision", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const claims = Array.from({ length: 130 }, (_, n) => claimOf(`charge-${n}`));
  await m.report(ALPHA, {
    runEvidence: runOf("alpha-run", { charges: claims }),
  });
  for (const claim of claims)
    expect(await m.hub.confirmCharge(confirmedOf(ALPHA, claim))).toEqual(
      accepted,
    );
  await m.settle();
  await m.readPull(ALPHA, {
    state: "merged",
    landed: {
      eventId: "landed",
      revision: 1,
      occurredAtMs: m.clock.ms,
      beforeSha: sha("b"),
      afterSha: sha("e"),
    },
  });
  const moved = () =>
    (
      f.db
        .query("SELECT count(*) AS n FROM charge WHERE merge_ms IS NOT NULL")
        .get() as { n: number }
    ).n;
  let before = moved();
  for (;;) {
    const step = await m.hub.maintainMeasurements("work");
    expect(step.ok).toBe(true);
    expect(moved() - before).toBeLessThanOrEqual(100);
    before = moved();
    if (step.ok && !step.changed && !("more" in step)) break;
  }
  expect(moved()).toBe(130);
});

test("a grandchild whose middle run was trimmed is counted in its stored grandparent", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(ALPHA, {
    usage: usageOf(lineOf()),
    runEvidence: runOf("middle", { parentRunId: "top" }),
  });
  m.clock.ms = DAY_ONE + 34 * DAY;
  const top = m.clock.ms;
  await m.report(BETA, {
    usage: usageOf(lineOf({ inputTokens: 300 })),
    runEvidence: runOf("top", { includesChildren: true }),
  });
  m.clock.ms = DAY_ONE + 40 * DAY;
  await m.settle();
  const next = { ...BETA, leaseId: "c".repeat(32) };
  await m.startAttempt(next, 2);
  await m.report(next, {
    attempt: 2,
    completedAtMs: top + DAY,
    usage: usageOf(lineOf()),
    runEvidence: runOf("bottom", { parentRunId: "middle" }),
  });
  expect(figures(m, reader, "input-tokens", top)).toEqual([
    { ...LINE, total: 300, count: 1 },
  ]);
  expect(figures(m, reader, "input-tokens", top + DAY)).toEqual([
    { kind: "absent", missing: 0 },
  ]);
});

test("a charge confirmed on merged work moves at most one batch with it", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const claims = Array.from({ length: 130 }, (_, n) => claimOf(`charge-${n}`));
  const last = claimOf("last");
  await m.report(ALPHA, {
    runEvidence: runOf("alpha-run", { charges: [...claims, last] }),
  });
  for (const claim of claims)
    expect(await m.hub.confirmCharge(confirmedOf(ALPHA, claim))).toEqual(
      accepted,
    );
  await m.readPull(ALPHA, {
    state: "merged",
    landed: {
      eventId: "landed",
      revision: 1,
      occurredAtMs: m.clock.ms,
      beforeSha: sha("b"),
      afterSha: sha("e"),
    },
  });
  expect(await m.hub.confirmCharge(confirmedOf(ALPHA, last))).toEqual(accepted);
  const moved = f.db
    .query("SELECT charge_id FROM charge WHERE merge_ms IS NOT NULL")
    .values()
    .flat();
  expect(moved.length).toBeLessThanOrEqual(100);
  expect(moved).toContain("last");
});

test("the month of an old day trimmed without its lineage is withdrawn", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(BETA, {
    usage: usageOf(lineOf({ inputTokens: 150 })),
    runEvidence: runOf("parent", { includesChildren: true }),
  });
  m.clock.ms += 40 * DAY;
  await m.settle();
  expect(figures(m, reader, "input-tokens", MONTH_ONE, "month")).toEqual([
    { ...LINE, total: 150, count: 1 },
  ]);
  f.db.run("UPDATE trimmed_evidence SET lineage=NULL");
  // The day has had its 400 days, and its month is kept for 24 months.
  m.clock.ms = DAY_ONE + 401 * DAY;
  await m.settle();
  expect(figures(m, reader, "input-tokens", MONTH_ONE, "month")).toEqual([
    { ...LINE, ...withdrawn(m) },
  ]);
});

test("a grandparent reported after its middle run was trimmed takes the grandchild's figure in", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  const reader = await m.grantReader(BOTH);
  await m.report(ALPHA, {
    usage: usageOf(lineOf()),
    runEvidence: runOf("middle", { parentRunId: "top" }),
  });
  m.clock.ms = DAY_ONE + 40 * DAY;
  await m.settle();
  const bottom = DAY_ONE + 35 * DAY;
  await m.report(BETA, {
    completedAtMs: bottom,
    usage: usageOf(lineOf()),
    runEvidence: runOf("bottom", { parentRunId: "middle" }),
  });
  expect(figures(m, reader, "input-tokens", bottom)).toEqual([
    { ...LINE, total: 100, count: 1 },
  ]);
  const next = { ...BETA, leaseId: "c".repeat(32) };
  await m.startAttempt(next, 2);
  await m.report(next, {
    attempt: 2,
    completedAtMs: bottom + DAY,
    usage: usageOf(lineOf({ inputTokens: 300 })),
    runEvidence: runOf("top", { includesChildren: true }),
  });
  expect(figures(m, reader, "input-tokens", bottom + DAY)).toEqual([
    { ...LINE, total: 300, count: 1 },
  ]);
  expect(figures(m, reader, "input-tokens", bottom)).toEqual([
    { kind: "absent", missing: 0 },
  ]);
});
