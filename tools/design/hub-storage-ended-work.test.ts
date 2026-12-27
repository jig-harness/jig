// Which items a machine's ended attempts of one outcome belong to, as the day's
// figures count them, and only those a reader may see.
import { expect, test } from "bun:test";
import {
  ALPHA,
  BETA,
  DAY,
  REPOSITORIES,
  type MeasuredHub,
  NOON,
  startedHub,
} from "./hub-measurement-fixture.ts";
import { recoveryFixture, runner } from "./hub-storage-recovery-fixture.ts";

type Report = Parameters<MeasuredHub["report"]>[1];

type Ended = ReturnType<MeasuredHub["hub"]["endedWork24h"]>;
const named = (read: Ended) =>
  read.ok
    ? {
        ok: true,
        attempts: Object.fromEntries(read.attempts),
        partial: read.partial,
      }
    : read;

test("a machine's ended attempts name their items, and a narrower grant names fewer", async () => {
  using f = recoveryFixture();
  const clock = { ms: NOON };
  const m = await startedHub(f, clock);
  using hub = m.hub;
  for (const [work, outcome] of [
    [ALPHA, "completed"],
    [BETA, "failed"],
  ] as const)
    expect(
      await m.report(work, {
        outcome,
        runEvidence: undefined,
      } as object as Report),
    ).toMatchObject({ ok: true });
  const both = await m.grantReader(["owner/repository", "owner/other"]);
  const read = (
    reader: typeof both,
    outcome: "completed" | "failed" | "aborted",
  ) => named(hub.endedWork24h(reader, runner.hostId, outcome));
  expect(read(both, "completed")).toEqual({
    ok: true,
    attempts: { [ALPHA.workId]: 1 },
    partial: false,
  });
  expect(read(both, "failed")).toEqual({
    ok: true,
    attempts: { [BETA.workId]: 1 },
    partial: false,
  });
  expect(read(both, "aborted")).toEqual({
    ok: true,
    attempts: {},
    partial: false,
  });
  // The figures agree: the day counts exactly what the items name.
  const day = hub.hostMetrics24h(both, runner.hostId);
  expect(day.ok && day.metrics).toMatchObject({
    completedAttempts: 1,
    failedAttempts: 1,
  });

  // The grant shrinks: the hidden attempt is neither named nor counted, and
  // the answer says that something is left out.
  const one = await m.grantReader(["owner/repository"]);
  expect(read(one, "failed")).toEqual({
    ok: true,
    attempts: {},
    partial: true,
  });
  expect(read(one, "completed")).toEqual({
    ok: true,
    attempts: { [ALPHA.workId]: 1 },
    partial: false,
  });
  // A reader of the old grant is refused rather than answered.
  expect(read(both, "completed")).toMatchObject({ ok: false });

  // The window slides: a day later nothing ended in it.
  clock.ms = NOON + DAY + 1;
  expect(read(one, "completed")).toEqual({
    ok: true,
    attempts: {},
    partial: false,
  });
});

test("while a purge stands in the window, no item of the day is named", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f, { ms: NOON });
  using hub = m.hub;
  for (const [work, outcome] of [
    [ALPHA, "completed"],
    [BETA, "failed"],
  ] as const)
    expect(
      await m.report(work, {
        outcome,
        runEvidence: undefined,
      } as object as Report),
    ).toMatchObject({ ok: true });
  const [, other] = REPOSITORIES;
  if (!other) throw new Error("expected a second repository");
  expect(await hub.purgeMeasurements(other)).toMatchObject({ ok: true });
  const reader = await m.grantReader(["owner/repository", "owner/other"]);
  // The day's figures are withheld, and so are the items behind them, even
  // before upkeep removes what the purge covers.
  const day = hub.hostMetrics24h(reader, runner.hostId);
  expect(day).toEqual({ ok: true, metrics: null });
  for (const outcome of ["completed", "failed"] as const)
    expect(named(hub.endedWork24h(reader, runner.hostId, outcome))).toEqual({
      ok: true,
      attempts: {},
      partial: true,
    });
});
