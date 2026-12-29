// Scope: the daily spend cap of a metered account in Hub storage. Two hosts
// launch on one account; what they start, finish, report or never start decides
// whether the next launch of the day fits.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { SpendCaps } from "../../packages/hub/src/storage/launch-spend.ts";
import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  effectDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import {
  accepted,
  grant,
  observation,
  trusted,
} from "./hub-storage-fixture.ts";
import {
  chainLink,
  type Fixture,
  initial,
  open,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";
import { DAY, DAY_ONE, HOUR, NOON } from "./hub-measurement-fixture.ts";

const DOLLAR = 1_000_000;
/** How long a restored Hub admits nothing. */
const RESTORE_HOLD = 360_000;
const FOREVER = DAY_ONE + 2_000 * DAY;
const other = { ...runner, hostId: "2".repeat(32) };
const hosts = [runner, other];
const price = {
  input: DOLLAR,
  output: 4 * DOLLAR,
  cacheRead: DOLLAR / 10,
  cacheWrite: 2 * DOLLAR,
};

const capsOf = (daily = 10, perRun = 2.5, timeZone = "UTC"): SpendCaps =>
  new Map([
    [
      "Cedar",
      {
        dailyMicros: daily * DOLLAR,
        perRunMicros: perRun * DOLLAR,
        timeZone,
        prices: new Map([["model-a", price]]),
      },
    ],
  ]);

type Route = NonNullable<
  Extract<
    Parameters<RecoveredHubStorage["reserveEffect"]>[0]["target"],
    { workflow: string }
  >["route"]
>;
const metered: Route = { runner: "sample", account: "Cedar", metered: true };

async function cappedHub(
  f: Fixture,
  spendCaps: SpendCaps | undefined = capsOf(),
  clock = { ms: NOON },
) {
  const { databasePath, instance } = f.config;
  const config = {
    databasePath,
    instance,
    ...(spendCaps ? { spendCaps } : {}),
  };
  let hub = await open({ ...f, config }, { now: () => clock.ms });
  let owned = false;
  using _unwind = {
    [Symbol.dispose]() {
      if (!owned) hub[Symbol.dispose]();
    },
  };
  for (const { hostId } of hosts) {
    expect(
      await hub.recordDirectoryGrant({
        ...grant,
        subject: hostId,
        expiresAtMs: FOREVER,
        destinations: ["work"],
      }),
    ).toEqual(accepted);
    expect(
      await hub.applyDirectoryGrant({
        subject: hostId,
        revision: grant.revision,
        destination: "work",
      }),
    ).toEqual(accepted);
  }
  expect(
    await hub.recordSourceObservation({
      ...trusted,
      kind: "tracker",
      observation,
    }),
  ).toEqual(accepted);
  const input = hub.nextSourceInvalidation(
    trackerPartition(observation.sourceInstanceId),
  );
  assert(input);
  const inputs = [input];
  expect(await hub.applySourceInvalidation(input)).toEqual(accepted);
  expect(await hub.confirmSourceInvalidation(input, clock.ms)).toEqual(
    accepted,
  );
  let count = 0;
  let authorityGeneration = 1;
  const seqs = new Map<string, { seq: number; prev: string }>();

  /** Claim a new piece of work on `host` and ask for its launch. */
  async function ask(
    host = runner,
    route: Route | null = metered,
    model = "model-a",
  ) {
    count += 1;
    const id = count.toString(16).padStart(32, "0");
    const workId = `issue:tracker:${count}`;
    expect(
      await hub.recordWorkOffer({
        ...host,
        workId,
        offerId: `offer-${count}`,
        target: "target",
        evidenceRevision: 1,
        evaluation: 1,
        remaining: 1,
        expiresAtMs: FOREVER,
        targets: [
          {
            kind: "branch",
            sourceInstanceId: "forge",
            repositoryId: "repository",
            ref: `refs/heads/${workId}`,
          },
        ],
        inputs,
      }),
    ).toEqual(accepted);
    const base = {
      ...host,
      nowMs: clock.ms,
      workId,
      attempt: 1,
      leaseId: id,
      authorityGeneration,
      expectedEvidenceRevision: 1,
      id: `wire-${count}`,
    };
    expect(
      await hub.claimWork({
        ...base,
        offerId: `offer-${count}`,
        evaluationGeneration: 1,
        idempotencyKey: `claim-${count}`,
        expiresAtMs: FOREVER,
      }),
    ).toMatchObject(accepted);
    const target = {
      workflow: "pickup",
      model,
      ...(route ? { route } : {}),
      workspaceDigest: `sha256:${"1".repeat(64)}`,
      bindingAuthorityGeneration: authorityGeneration,
    } as const;
    const effect = { effectKind: "launch", target } as const;
    const request = {
      ...base,
      ...effect,
      reservationId: id,
      idempotencyKey: `reserve-${count}`,
      effectDigest: effectDigest({ ...effect, workId, attempt: 1 }),
      evidenceDeadlineAtMs: clock.ms + HOUR,
    };
    return { base, id, request, reply: await hub.reserveEffect(request) };
  }

  type Launch = Awaited<ReturnType<typeof ask>>;
  const settle = async (
    { base, id }: Launch,
    key: string,
    appliedProof: object,
  ) => {
    const settled = await hub.settleEffect(
      {
        ...base,
        reservationId: id,
        invocationId: id,
        id: `${key}-${id}`,
        idempotencyKey: `${key}-${id}`,
        nowMs: clock.ms,
      },
      { resolution: "confirmed-applied", appliedProof } as Parameters<
        typeof hub.settleEffect
      >[1],
    );
    expect(settled).toMatchObject({ ok: true });
  };

  owned = true;
  return {
    get hub() {
      return hub;
    },
    clock,
    ask,
    /** Go on from this backup, and wait until the restored Hub admits work
     * again. */
    async restore(backup: string) {
      hub[Symbol.dispose]();
      const fence = await f.anchor.readCoordinator(initial.instanceId);
      assert(fence.ok);
      hub = await open(
        { ...f, config: { ...config, databasePath: backup } },
        {
          now: () => clock.ms,
          expectedFence: fence.value,
          reason: "restore",
        },
      );
      authorityGeneration += 1;
      clock.ms += RESTORE_HOLD;
      expect(hub.quarantine().active).toBe(false);
    },
    /** Ask for a launch that must be admitted, and start its worker. */
    async start(host = runner, route = metered) {
      const launch = await ask(host, route);
      expect(launch.reply).toMatchObject({ ok: true });
      const { base, id } = launch;
      const at = seqs.get(host.hostId) ?? {
        seq: 0,
        prev: journalGenesis({
          instanceId: initial.instanceId,
          hostId: host.hostId,
          incarnation: host.boot,
        }),
      };
      const link = chainLink(at.seq + 1, at.prev, "consume-pending", id, id);
      seqs.set(host.hostId, { seq: link.seq, prev: link.entryDigest });
      expect(
        await hub.consumeEffect({
          ...base,
          reservationId: id,
          invocationId: id,
          journalTipSeq: link.seq,
          journalTipDigest: link.entryDigest,
          anchorExtension: [link],
        }),
      ).toMatchObject({ ok: true });
      await settle(launch, "started", {
        kind: "launch-started",
        workerRunId: `run-${id}`,
        startedAtMs: clock.ms,
      });
      return launch;
    },
    exit: (launch: Launch) =>
      settle(launch, "exited", {
        kind: "launch-exited",
        workerRunId: `run-${launch.id}`,
        exitCode: 0,
        zeroLiveProcesses: true,
        exitedAtMs: clock.ms,
      }),
    async report(
      { base }: Launch,
      tokens: {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
      },
      {
        coverage = "complete",
        model = "model-a",
        key = "report",
        startedAtMs = NOON,
        sourceEventId,
      }: {
        coverage?: "complete" | "partial";
        model?: string;
        key?: string;
        startedAtMs?: number;
        sourceEventId?: string;
      } = {},
    ) {
      const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = tokens;
      const reply = await hub.recordWorkResult({
        id: `${key}-${base.workId}`,
        authorityGeneration: 1,
        nowMs: clock.ms,
        hostId: base.hostId,
        result: {
          idempotencyKey: `${key}-${base.workId}`,
          workId: base.workId,
          attempt: 1,
          leaseId: base.leaseId,
          resultKind: "terminal",
          outcome: "completed",
          evidenceRevision: 1,
          completedAtMs: clock.ms,
          runEvidence: {
            runId: `run-${base.workId}`,
            stage: "implement",
            coverage,
            billingClass: "metered",
            includesChildren: false,
          },
          usage: {
            inputTokens: input,
            outputTokens: output,
            tokenBreakdown: [
              {
                provider: "sample",
                model,
                stage: "implement",
                inputTokens: input,
                outputTokens: output,
                cacheReadTokens: cacheRead,
                cacheWriteTokens: cacheWrite,
                startedAtMs,
                endedAtMs: clock.ms,
                ...(sourceEventId ? { sourceEventId } : {}),
              },
            ],
          },
        },
      });
      expect(reply).toMatchObject({ ok: true });
    },
    [Symbol.dispose]() {
      hub[Symbol.dispose]();
    },
  };
}

const REACHED = "The account has reached its daily spend cap";
const refused = (reason: string, retryMs: number) =>
  ({ ok: false, code: "spend-cap", reason, retryMs }) as const;
const reached = (retryMs: number) => refused(REACHED, retryMs);
const admitted = { ok: true, changed: true };

test("two hosts share one daily total, and runs under way go on", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f);
  const running = [];
  for (const host of [runner, other, runner, other])
    running.push(await m.start(host));
  // Four runs at $2.50 may use the whole $10.
  for (const host of hosts)
    expect((await m.ask(host)).reply).toEqual(reached(600_000));
  const [first] = running;
  assert(first);
  await m.exit(first);
  // It used $0.50, so $2 of its ceiling is free again: not enough for a run.
  await m.report(first, { input: 100_000, output: 100_000 });
  expect((await m.ask(other)).reply).toEqual(reached(600_000));
});

test("a whole price replaces the ceiling of its run and makes room", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(5.3));
  const first = await m.start();
  await m.start(other);
  expect((await m.ask()).reply).toEqual(reached(600_000));
  // 1M cached reads at $0.10 with cache writes of $0.20: nothing like $2.50.
  await m.report(first, { cacheRead: 1_000_000, cacheWrite: 100_000 });
  await m.exit(first);
  const rows = f.db
    .query<{ body: string }, []>(
      "SELECT body FROM event_record WHERE family='launch-spend' ORDER BY entity",
    )
    .all();
  expect(JSON.parse(rows[0]?.body ?? "")).toMatchObject({
    runs: {
      "run-issue:tracker:1": {
        micros: 300_000,
        whole: true,
      },
    },
  });
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("usage that is partial or has no price counts at the ceiling or above it", async () => {
  for (const [tokens, options, next] of [
    [{ input: 1_000 }, { coverage: "partial" }, admitted],
    [{ input: 1_000 }, { model: "model-b" }, admitted],
    // $3 of a partial report is above the ceiling and leaves $2 of $5.
    [{ input: 3_000_000 }, { coverage: "partial" }, reached(12 * HOUR)],
  ] as const) {
    using f = recoveryFixture();
    using m = await cappedHub(f, capsOf(5));
    const run = await m.start();
    await m.report(run, tokens, options);
    await m.exit(run);
    expect((await m.ask(other)).reply).toMatchObject(next);
    if (next === admitted)
      expect((await m.ask(other)).reply).toMatchObject({ ok: false });
  }
});

test("a repeated, smaller or later report never adds to a run or takes from it", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(4.9));
  const run = await m.start();
  await m.report(run, { input: 2_400_000 }, { key: "one" });
  await m.report(run, { input: 2_400_000 }, { key: "two" });
  await m.report(run, { input: 1 }, { key: "three", coverage: "partial" });
  await m.exit(run);
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("a report of tokens that the complete one lacks leaves the run at its ceiling", async () => {
  // In either order, and also when a model without a price adds the tokens.
  for (const [tokens, more] of [
    [{ input: 200_000 }, { coverage: "partial" }],
    [{ input: 200_000 }, { model: "model-b" }],
    // As many tokens, but not the same ones.
    [{ input: 100_000 }, { model: "model-b", coverage: "partial" }],
    [{ output: 25_000 }, { coverage: "partial" }],
    // The same tokens again from another start or event are other usage.
    [{ input: 100_000 }, { startedAtMs: NOON - 1 }],
    [{ input: 100_000 }, { sourceEventId: "b", coverage: "partial" }],
  ] as const)
    for (const isFirst of [true, false]) {
      using f = recoveryFixture();
      using m = await cappedHub(f, capsOf(4.9));
      const run = await m.start();
      const whole = () => m.report(run, { input: 100_000 }, { key: "whole" });
      if (!isFirst) await whole();
      await m.report(run, tokens, { ...more, key: "more" });
      if (isFirst) await whole();
      await m.exit(run);
      expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
    }
});

test("a launch that nothing settled counts however old it is", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(2.5));
  const run = await m.start();
  m.clock.ms += 30 * DAY;
  expect((await m.ask()).reply).toEqual(reached(600_000));
  // The day it ends pays for it as well.
  await m.exit(run);
  expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
  m.clock.ms += DAY;
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("a cap that is set while agents run counts them", async () => {
  using f = recoveryFixture();
  const caps = new Map(capsOf(7.4));
  const cap = caps.get("Cedar");
  assert(cap);
  caps.clear();
  using m = await cappedHub(f, caps);
  const plain = { runner: "sample", account: "Cedar" };
  const [reported, ended, running] = [
    await m.start(runner, plain),
    await m.start(other, plain),
    await m.start(runner, plain),
  ];
  assert(reported && ended && running);
  await m.exit(ended);
  caps.set("Cedar", cap);
  // $0.10 is known of the first, and the other two count at $2.50 each.
  await m.report(reported, { input: 100_000 });
  await m.exit(reported);
  expect((await m.ask()).reply).toEqual(reached(600_000));
  await m.report(running, { input: 2_300_000 });
  await m.exit(running);
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("reports that each know another kind of tokens add up", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(17.4));
  const run = await m.start();
  const partial = { coverage: "partial" } as const;
  await m.report(run, { input: 3_000_000 }, { ...partial, key: "one" });
  await m.report(run, { output: 3_000_000 }, { ...partial, key: "two" });
  await m.exit(run);
  // $3 and $12 of $17.40 leave no room for $2.50.
  expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
});

test("reports of two starts of one run add up", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(7.4));
  const run = await m.start();
  await m.report(run, { input: 2_500_000 }, { key: "one" });
  await m.report(run, { input: 2_500_000 }, { key: "two", startedAtMs: 1 });
  await m.exit(run);
  // $5 of $7.40 leave no room for $2.50.
  expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
});

test("a launch that a fence or the operator ended counts on that day", async () => {
  for (const [status, evidence, terminal] of [
    ["confirmed-absent", "absenceEvidence", "terminalExitObservedAtMs"],
    ["operator-resolved", "operatorDecision", "resolvedAtMs"],
  ] as const) {
    using f = recoveryFixture();
    using m = await cappedHub(f, capsOf(2.5));
    const run = await m.start();
    m.clock.ms += 2 * DAY;
    f.db.query("UPDATE effect SET status=?,evidence=? WHERE reservation=?").run(
      status,
      JSON.stringify({
        [evidence]: {
          kind: "runtime-fence",
          decision: "applied",
          [terminal]: m.clock.ms,
        },
      }),
      run.id,
    );
    expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
    m.clock.ms += DAY;
    expect((await m.ask()).reply).toMatchObject(admitted);
  }
});

test("a cap that is set after a run of many days ended today counts it", async () => {
  using f = recoveryFixture();
  const caps = new Map(capsOf(2.5));
  const cap = caps.get("Cedar");
  assert(cap);
  caps.clear();
  using m = await cappedHub(f, caps);
  const run = await m.start(runner, { runner: "sample", account: "Cedar" });
  m.clock.ms += 3 * DAY;
  await m.exit(run);
  caps.set("Cedar", cap);
  expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
});

test("an overrun counts in full and waits for the account's next day", async () => {
  using f = recoveryFixture();
  // 12:00 UTC is 13:00 in Amsterdam, whose day ends an hour before UTC's.
  using m = await cappedHub(f, capsOf(10, 2.5, "Europe/Amsterdam"));
  const run = await m.start();
  await m.report(run, { input: 9_000_000 });
  await m.exit(run);
  expect((await m.ask()).reply).toEqual(reached(11 * HOUR));
  m.clock.ms += 11 * HOUR - 1;
  expect((await m.ask()).reply).toEqual(reached(1));
  m.clock.ms += 1;
  expect((await m.ask(other)).reply).toMatchObject(admitted);
});

test("a run that goes on past midnight counts on both days", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(2.5));
  const run = await m.start();
  m.clock.ms += DAY;
  expect((await m.ask()).reply).toEqual(reached(600_000));
  await m.exit(run);
  expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
  m.clock.ms += DAY;
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("a launch that never started gives its ceiling back", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(2.5));
  const { reply } = await m.ask();
  expect(reply).toMatchObject(admitted);
  expect((await m.ask(other)).reply).toEqual(reached(600_000));
  // The reservation lives a minute, and no worker can start on it after that.
  m.clock.ms += 60_000;
  expect((await m.ask(other)).reply).toMatchObject(admitted);
});

test("the same request again takes no second share of the day", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(5));
  const { request, reply } = await m.ask();
  expect(reply).toMatchObject(admitted);
  expect(await m.hub.reserveEffect(request)).toMatchObject({
    ok: true,
    changed: false,
  });
  expect((await m.ask(other)).reply).toMatchObject(admitted);
});

test("a metered launch needs a cap for its account and a price for its model", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f);
  const noCap = refused(
    "The Hub has no spend cap for this metered account",
    HOUR,
  );
  const { account: _, ...unnamed } = metered;
  expect((await m.ask(runner, { ...metered, account: "Birch" })).reply).toEqual(
    noCap,
  );
  expect((await m.ask(runner, unnamed)).reply).toEqual(noCap);
  expect((await m.ask(runner, metered, "model-b")).reply).toEqual(
    refused("The account's spend cap has no price for this model", HOUR),
  );
});

test("a Hub without caps, or an account paid by plan, launches as before", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, new Map());
  for (const route of [
    null,
    { runner: "sample" },
    { runner: "sample", account: "Cedar" },
  ])
    expect((await m.ask(runner, route)).reply).toMatchObject(admitted);
  expect(
    f.db.query("SELECT 1 FROM event_record WHERE family='launch-spend'").all(),
  ).toEqual([]);
});

test("a pickup that the cap kept from starting gets its try back", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(2.5));
  await m.start();
  const { base, reply } = await m.ask(other);
  expect(reply).toEqual(reached(600_000));
  expect(
    await m.hub.releaseLease({
      ...base,
      idempotencyKey: "release",
      reason: "runner-budget-exhausted",
    }),
  ).toMatchObject({ ok: true });
  expect(
    f.db
      .query("SELECT remaining FROM work_order WHERE work_id=?")
      .get(base.workId),
  ).toEqual({ remaining: 1 });
});

test("an old backup neither forgets nor repeats what the day already spent", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(10));
  // Two copies of one moment, since the first restore writes to its own.
  const [backup, sameBackup] = ["first", "second"].map((name) => {
    const path = join(f.dir, `backup-${name}.sqlite`);
    f.db.query("VACUUM INTO ?").run(path);
    return path;
  });
  assert(backup && sameBackup);
  const reported = await m.start();
  await m.report(reported, { input: 5_000_000 });
  await m.exit(reported);
  // Without a report a run counts at its ceiling of $2.50.
  await m.exit(await m.start(other));

  await m.restore(backup);
  // Of $10, $7.50 is spent. Forgetting a run, or only the price of the first,
  // would let two more start, and counting either twice would let none.
  await m.exit(await m.start());
  expect((await m.ask(other)).reply).toMatchObject({ reason: REACHED });

  await m.restore(sameBackup);
  expect((await m.ask(other)).reply).toMatchObject({ reason: REACHED });
  // The next day starts with nothing spent.
  m.clock.ms = NOON + DAY;
  expect((await m.ask(other)).reply).toMatchObject(admitted);
});
