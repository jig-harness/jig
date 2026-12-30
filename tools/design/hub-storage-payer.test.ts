// Scope: whose accounts may pay for a launch in Hub storage: those of the payer
// that the administrator named, and a stand-in when none of them can start.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  type PayingAccounts,
  payerRefusal,
} from "../../packages/hub/src/storage/launch-payer.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/work-id.ts";
import { accepted, grant } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";
import { HOUR } from "./hub-measurement-fixture.ts";

import type { HostStatusRequest } from "../../packages/protocol/src/contract/entry.ts";
import {
  FOREVER,
  other,
  hosts,
  capsOf,
  payingFor,
  type Route,
  cappedHub,
  refused,
  reached,
  admitted,
} from "./hub-account-launch-fixture.ts";
import { databaseAt, ownerEnrollment } from "./hub-storage-fixture.ts";

const on = (account: string): Route => ({ runner: "sample", account });
const barredFrom = (account: string) =>
  refused(
    `Account ${account} may not pay for work here until the administrator allows it in Jig's setting payer`,
    HOUR,
  );

test("only the accounts of an allowed payer launch, on every host", async () => {
  using f = recoveryFixture();
  const paying = payingFor("Cedar", "Birch");
  using m = await cappedHub(f, undefined, undefined, paying);
  // Two launches at the same moment are judged each for its own account.
  const [allowed, barred] = await Promise.all([
    m.ask(runner, on("Birch")),
    m.ask(other, on("Maple")),
  ]);
  expect(allowed.reply).toMatchObject(admitted);
  expect(barred.reply).toEqual(barredFrom("Maple"));
  expect((await m.ask(other, on("Birch"))).reply).toMatchObject(admitted);
  expect((await m.ask(runner, { runner: "sample" })).reply).toEqual(
    refused(
      "Runner sample may not start work here until the administrator gives it an account that Jig's setting payer allows",
      HOUR,
    ),
  );
  expect((await m.ask(runner, null)).reply).toMatchObject({
    code: "spend-cap",
  });
});

test("a refusal stays with its attempt and tells the host's hour from a limit", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, undefined, undefined, payingFor("Cedar"));
  const { base } = await m.ask(other, { runner: "beta", account: "Maple" });
  const { hub, clock } = m;
  const { workId, hostId } = base;
  expect(
    await hub.releaseLease({
      ...base,
      id: "release",
      reason: "runner-budget-exhausted",
    }),
  ).toMatchObject({ ok: true });
  // The row is read with the item, which the source knows by now.
  const partition = trackerPartition("tracker");
  expect(await hub.addPartition(partition)).toMatchObject({ ok: true });
  const target = sourceItemOf(workId)?.item;
  assert(target);
  expect(
    await hub.recordTrustedRead({
      captured: hub.captureSourceTarget({ partition, target }),
      sourceUpdatedAtMs: clock.ms,
      coverage: "complete",
      links: [],
      reads: [
        {
          kind: "tracker",
          verifiedRepositoryId: "1",
          observation: {
            sourceInstanceId: "tracker",
            namespace: "1",
            itemId: "1",
            observedAtMs: clock.ms + 1,
            state: "open",
            title: "Work",
          },
        },
      ],
    }),
  ).toEqual(accepted);
  const { reason } = barredFrom("Maple");
  expect(hub.workItem(workId, ["1"])?.attempt).toMatchObject({
    terminal: "released:runner-budget-exhausted",
    payerRefusal: reason,
  });

  const wall = (provider: string, resetsAtMs: number) => ({
    provider,
    state: "exhausted" as const,
    resetsAtMs,
  });
  const barredWith = async (hostSampleSeq: number, ...walls: object[]) => {
    const message = {
      kind: "host.status",
      v: 1,
      id: `status-${hostSampleSeq}`,
      payload: {
        hostSampleSeq,
        sampledAtMs: clock.ms,
        totalSlots: 1,
        availableSlots: 1,
        activeAttempts: 0,
        degraded: true,
        accountWalls: walls,
      },
    } as unknown as Parameters<typeof hub.recordHostStatus>[1];
    expect(
      await hub.recordHostStatus({ ...other, nowMs: clock.ms }, message),
    ).toMatchObject({ ok: true });
    return [...hub.hostCapacityFacts(hostId, clock.ms).payerBarred.keys()];
  };
  const until = clock.ms + HOUR;
  // One answer holds for every runner of the account, and for no other.
  expect(
    await barredWith(
      1,
      wall("beta", until),
      wall("beta-high", until),
      wall("own", until + 1),
    ),
  ).toEqual(["beta", "beta-high"]);
  // What outlasts the refusal has another cause, and an end.
  expect(await barredWith(2, wall("beta", until + HOUR))).toEqual([]);
  clock.ms = until;
  expect(await barredWith(3, wall("beta", until))).toEqual([]);
});

test("two accounts refused at one moment each keep their own reason", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, undefined, undefined, payingFor("Cedar"));
  const { hub, clock } = m;
  await m.ask(other, { runner: "beta", account: "Maple" });
  await m.ask(other, { runner: "gamma", account: "Birch" });
  const until = clock.ms + HOUR;
  const message = {
    kind: "host.status",
    v: 1,
    id: "status-1",
    payload: {
      hostSampleSeq: 1,
      sampledAtMs: clock.ms,
      totalSlots: 1,
      availableSlots: 1,
      activeAttempts: 0,
      degraded: true,
      accountWalls: ["beta", "gamma"].map((provider) => ({
        provider,
        state: "exhausted" as const,
        resetsAtMs: until,
      })),
    },
  } as unknown as Parameters<typeof hub.recordHostStatus>[1];
  expect(
    await hub.recordHostStatus({ ...other, nowMs: clock.ms }, message),
  ).toMatchObject({ ok: true });
  const { payerBarred } = hub.hostCapacityFacts(other.hostId, clock.ms);
  expect(payerBarred.get("beta")?.reason).toBe(barredFrom("Maple").reason);
  expect(payerBarred.get("gamma")?.reason).toBe(barredFrom("Birch").reason);
});

test("every kind of launch asks who pays", () => {
  const { bindingAuthorityGeneration, ...launch } = {
    bindingAuthorityGeneration: 1,
    targetKind: "launch",
    model: "model-a",
  };
  for (const workflow of [
    "pickup",
    "conflict.resolve",
    "review.respond",
    "ci.repair",
    "followup.execute",
    "owner.duty",
  ]) {
    const target = (account: string) =>
      ({
        ...launch,
        bindingAuthorityGeneration,
        workflow,
        route: on(account),
      }) as unknown as Parameters<typeof payerRefusal>[1];
    const paying = payingFor("Cedar");
    expect(payerRefusal(paying, target("Maple"))).toEqual(barredFrom("Maple"));
    expect(payerRefusal(paying, target("Cedar"))).toBeUndefined();
  }
});

test("without the setting every account launches, also one that nobody names", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f);
  for (const route of [on("Birch"), on("Maple"), { runner: "sample" }, null])
    expect((await m.ask(runner, route)).reply).toMatchObject(admitted);
});

test("an allowed payer's metered account still keeps to its cap", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(2.5), undefined, payingFor("Cedar"));
  await m.start();
  expect((await m.ask(other)).reply).toEqual(reached(600_000));
});

test("a payer taken out ends its next launch and not the run under way", async () => {
  using f = recoveryFixture();
  const both = payingFor("Cedar", "Birch");
  using m = await cappedHub(f, undefined, undefined, both);
  const running = await m.start(runner, on("Birch"));
  const reserved = await m.ask(other, on("Birch"));
  expect(reserved.reply).toMatchObject(admitted);
  await m.restart(payingFor("Cedar"));
  // What was reserved under the earlier setting starts nothing any more.
  expect(await m.consume(reserved)).toEqual(barredFrom("Birch"));
  expect((await m.ask(other, on("Birch"))).reply).toEqual(barredFrom("Birch"));
  await m.report(running, { input: 1_000 });
  await m.exit(running);
  // The setting is allowed again, or gone: the account pays as before.
  await m.restart(both);
  expect(await m.consume(reserved)).toMatchObject({ ok: true });
  await m.restart();
  expect((await m.ask(runner, on("Maple"))).reply).toMatchObject(admitted);
});

const MINUTE = 60_000;
const REPO = "example/sample";
/** Birch only stands in for the two accounts of the payer. */
const PAYING: PayingAccounts = {
  own: new Set(["Cedar", "Oak"]),
  standIns: new Set(["Birch"]),
};
type Budget = NonNullable<
  HostStatusRequest["payload"]["accountBudgets"]
>[number];
const account = (name: string, more: Partial<Budget> = {}): Budget => ({
  name,
  provider: "anthropic",
  shared: true,
  windows: [],
  readAtMs: null,
  limitUntilMs: null,
  ...more,
});

/** Two enrolled hosts and a Hub that has run long enough to know who is up. */
async function standInHub(f: Fixture, enrolled = hosts) {
  for (const { hostId, boot, grantRevision } of enrolled)
    ownerEnrollment(
      f.db,
      {
        ...grant,
        subject: hostId,
        incarnation: boot,
        revision: grantRevision,
        expiresAtMs: FOREVER,
      },
      REPO,
    );
  using resources = new DisposableStack();
  const m = resources.use(await cappedHub(f, undefined, undefined, PAYING));
  let seq = 0;
  const { clock } = m;
  /** Time in which these hosts ask for work as they do, and no other. */
  const passes = (minutes: number, ...asking: (typeof runner)[]) => {
    for (let step = 0; step <= minutes * 2; step += 1) {
      if (step) clock.ms += MINUTE / 2;
      for (const { hostId } of asking) m.hub.feedAsked(hostId);
    }
  };
  passes(3, runner);
  const says = async (
    host: typeof runner,
    accountBudgets?: Budget[],
    more: Partial<HostStatusRequest["payload"]> = {},
  ) => {
    seq += 1;
    const message = {
      kind: "host.status",
      v: 1,
      id: `status-${seq}`,
      payload: {
        hostSampleSeq: seq,
        sampledAtMs: clock.ms,
        totalSlots: 1,
        availableSlots: 1,
        activeAttempts: 0,
        degraded: false,
        ...(accountBudgets ? { accountBudgets } : {}),
        ...more,
      },
    } as unknown as Parameters<typeof m.hub.recordHostStatus>[1];
    expect(
      await m.hub.recordHostStatus({ ...host, nowMs: clock.ms }, message),
    ).toMatchObject({ ok: true });
  };
  const ask = (host = runner, name = "Birch") => m.ask(host, on(name));
  /** The same for work whose offer names its repository. */
  const askInRepo = (host = runner, repo = REPO) =>
    m.ask(host, on("Birch"), undefined, (workId, offerId) => {
      using db = databaseAt(f.config.databasePath);
      db.run(
        `INSERT INTO stream_delta(p,audience,stream_seq,part,revision,binding,delta)
          SELECT 'work','dispatcher',coalesce(max(stream_seq),0)+1000,0,1,?,? FROM stream_delta`,
        [host.hostId, JSON.stringify({ workId, offerId, repo })],
      );
    });
  const whyOf = (launch: Awaited<ReturnType<typeof ask>>) => {
    using db = databaseAt(f.config.databasePath);
    const rows = db
      .query<{ body: string }, [string]>(
        "SELECT body FROM event_record WHERE family='launch-stand-in' AND entity=?",
      )
      .all(launch.base.workId);
    return rows.map(
      ({ body }) => (JSON.parse(body) as { reason: string }).reason,
    );
  };
  const owned = resources.move();
  return {
    ...m,
    get hub() {
      return m.hub;
    },
    passes,
    says,
    ask,
    askInRepo,
    whyOf,
    [Symbol.dispose]: () => owned.dispose(),
  };
}

const waitsFor = (own: string) =>
  refused(
    `Account Birch only stands in, and Jig can't rule out that account ${own} can start this work`,
    5 * MINUTE,
  );
const paused = {
  usableSlots: 0,
  availableSlots: 0,
  limitedBy: "paused",
} as const;
const standsIn = (causes: string) => [
  `Account Birch stands in, as none of the payer's own accounts can start this work: ${causes}`,
];

test("a stand-in never runs beside an own account that is free on another host", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  await m.says(runner, [account("Birch")]);
  await m.says(other, [account("Cedar")]);
  // Two hosts at once get the same answer.
  const both = await Promise.all([m.ask(runner), m.ask(other)]);
  for (const launch of both) {
    expect(launch.reply).toEqual(waitsFor("Cedar"));
    expect(m.whyOf(launch)).toEqual([]);
  }
});

test("a stand-in runs when each own account is at its limit, paused or on no machine that is up", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  const spent = account("Cedar", { limitUntilMs: m.clock.ms + HOUR });
  await m.says(other, [account("Oak")]);
  await m.says(runner, [account("Birch"), spent]);
  expect((await m.ask()).reply).toEqual(waitsFor("Oak"));
  await m.says(other, [account("Oak"), spent], { usableSlots: 0 });
  expect((await m.ask()).reply).toEqual(waitsFor("Oak"));
  await m.says(other, [account("Oak"), spent], paused);
  const stopped = await m.ask();
  expect(stopped.reply).toMatchObject(admitted);
  expect(m.whyOf(stopped)).toEqual(
    standsIn("Cedar is at its limit, Oak is paused"),
  );
  m.passes(3, runner);
  await m.says(runner, [account("Birch"), spent]);
  const alone = await m.ask();
  expect(alone.reply).toMatchObject(admitted);
  expect(m.whyOf(alone)).toEqual(
    standsIn("Cedar is at its limit, Oak is on no machine that is up"),
  );
  // Another sign-in of the same name could start.
  await m.says(runner, [account("Cedar"), account("Birch"), spent]);
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
});

test("no word on a missing reading proves that an own account can't start", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  const spent = account("Oak", { limitUntilMs: m.clock.ms + HOUR });
  await m.says(other, []);
  // The skipped runner may be another account's: the report names no account.
  const accountWalls = [
    { provider: "own", state: "exhausted" as const, resetsAtMs: null },
  ];
  for (const noReading of [
    "sign-in-ended",
    "access-expired",
    "read-failed",
    "not-read-yet",
    "not-permitted",
    "no-limit-published",
    "a-later-word",
  ])
    for (const more of [{}, { accountWalls }]) {
      await m.says(runner, [spent, account("Cedar", { noReading })], more);
      expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
    }
});

test("an own account that no machine names may still start", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  const spent = account("Cedar", { limitUntilMs: m.clock.ms + HOUR });
  // One sign-in under two names is reported under the first one.
  await m.says(runner, [spent, account("Maple")]);
  await m.says(other, []);
  expect((await m.ask()).reply).toEqual(waitsFor("Oak"));
  m.passes(3, runner);
  await m.says(runner, [spent, account("Maple")]);
  expect((await m.ask()).reply).toEqual(waitsFor("Oak"));
});

test("an own account that is free again before the launch stops the stand-in", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  await m.says(runner, [
    account("Cedar", { limitUntilMs: m.clock.ms + MINUTE / 2 }),
  ]);
  await m.says(other, [account("Oak")], paused);
  const launch = await m.ask();
  expect(launch.reply).toMatchObject(admitted);
  // No newer report: the limit ends by the clock.
  m.clock.ms += MINUTE / 2;
  expect(await m.consume(launch)).toEqual(waitsFor("Cedar"));
});

const OWN = [account("Cedar"), account("Oak")];
const SPENT = OWN.map((own) => ({ ...own, limitUntilMs: FOREVER }));

test("a machine is gone only after a time in which it could have asked", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  const answer = async (host = runner) => {
    await m.says(host, []);
    return (await m.ask(host)).reply;
  };
  await m.says(other, OWN);
  m.passes(2.5, runner);
  expect(await answer()).toEqual(waitsFor("Cedar"));
  m.passes(0.5, runner);
  expect(await answer()).toMatchObject(admitted);
  // It asks again, though its last report is old.
  m.hub.feedAsked(other.hostId);
  expect(await answer()).toEqual(waitsFor("Cedar"));
  m.passes(3, runner);
  expect(await answer()).toMatchObject(admitted);
  // The Hub stood still or its clock jumped: nobody could ask meanwhile.
  m.clock.ms += 5 * MINUTE;
  expect(await answer()).toEqual(waitsFor("Cedar"));
  m.passes(2.5, runner);
  expect(await answer()).toEqual(waitsFor("Cedar"));
  m.passes(0.5, runner);
  expect(await answer()).toMatchObject(admitted);
  m.passes(4, runner);
  m.clock.ms -= MINUTE;
  expect(await answer()).toEqual(waitsFor("Cedar"));
  m.passes(2.5, runner);
  expect(await answer()).toEqual(waitsFor("Cedar"));
  m.passes(1.5, runner);
  expect(await answer()).toMatchObject(admitted);
  // The time counts from the first request after a start, however long it took.
  await m.restart(PAYING);
  m.clock.ms += 10 * MINUTE;
  expect(await answer()).toEqual(waitsFor("Cedar"));
  m.passes(2.5, runner);
  expect(await answer()).toEqual(waitsFor("Cedar"));
  m.passes(0.5, runner);
  expect(await answer()).toMatchObject(admitted);
});

test("a report without accounts, or from before the clock went back, leaves all open", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  await m.says(runner, SPENT);
  await m.says(other, OWN, paused);
  expect((await m.ask()).reply).toMatchObject(admitted);
  // A fresh report shows that its host is up, also when it asks for no work.
  await m.says(other, undefined, paused);
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
  await m.says(other, OWN, paused);
  m.clock.ms -= MINUTE;
  await m.says(runner, SPENT);
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
});

test("an old report proves nothing while its machine may be up", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  await m.says(other, SPENT);
  m.passes(1.5, runner);
  await m.says(runner, SPENT);
  expect((await m.ask()).reply).toMatchObject(admitted);
  m.passes(1, runner);
  await m.says(runner, SPENT);
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
});

test("a machine that left the Hub names no account any more", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  await m.says(other, OWN);
  m.passes(3, runner);
  await m.says(runner, []);
  expect((await m.ask()).reply).toMatchObject(admitted);
  f.db.run(
    "UPDATE event_record SET body=replace(body,'\"active\"','\"revoked\"') WHERE family='enrollment' AND entity=?",
    [other.hostId],
  );
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
});

test("a machine that just joined may be up before it asks", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  await m.says(runner, SPENT);
  expect((await m.ask()).reply).toMatchObject(admitted);
  f.db.run(
    "UPDATE event_record SET occurred_ms=? WHERE family='enrollment' AND entity=?",
    [m.clock.ms, other.hostId],
  );
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
  m.passes(3, runner);
  await m.says(runner, SPENT);
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("a machine that asks for a launch is up, whatever it reported", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  await m.says(runner, OWN);
  m.passes(4, other);
  await m.says(other, []);
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
  expect((await m.ask(other)).reply).toMatchObject(admitted);
});

test("a machine that is not enrolled gets no stand-in", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f, [other]);
  await m.says(other, OWN, paused);
  await m.says(runner, []);
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
});

test("a machine whose grant has ended still names its accounts, and holds nothing up", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  await m.says(other, OWN);
  ownerEnrollment(
    f.db,
    {
      ...grant,
      subject: other.hostId,
      incarnation: other.boot,
      revision: other.grantRevision + 1,
      expiresAtMs: m.clock.ms + MINUTE,
    },
    REPO,
  );
  m.passes(2.5, runner);
  await m.says(runner, []);
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
  m.passes(0.5, runner);
  await m.says(runner, []);
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("a busy machine and an earlier handover leave a stand-in waiting", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  const spent = account("Oak", { limitUntilMs: m.clock.ms + HOUR });
  await m.says(runner, [spent]);
  await m.says(other, [account("Cedar")]);
  // This attempt has the only slot there, and may give it back.
  const asking = await m.ask(other, "Cedar");
  expect(asking.reply).toMatchObject(admitted);
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
  expect(await m.consume(asking)).toMatchObject({ ok: true });
  await m.says(other, [account("Cedar")], {
    usableSlots: 1,
    availableSlots: 0,
    activeAttempts: 1,
  });
  const reply = await m.ask();
  expect(reply.reply).toEqual(waitsFor("Cedar"));
  expect(m.whyOf(reply)).toEqual([]);
  expect((await m.ask(other)).reply).toEqual(waitsFor("Cedar"));
  // The earlier handover still has no outcome when the machine reports again.
  m.clock.ms += 1;
  await m.says(other, [account("Cedar")]);
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
  await m.says(other, [account("Cedar")], { ...paused, limitedBy: "draining" });
  expect((await m.ask()).reply).toMatchObject(admitted);
  await m.says(other, [account("Cedar")]);
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
});

test("only a pause stops a whole machine: no other cause of zero slots counts", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  await m.says(runner, SPENT.slice(1));
  const causes = ["load", "accounts", "coding-tools", "a-later-word"];
  for (const limitedBy of causes) {
    await m.says(other, OWN.slice(0, 1), { ...paused, limitedBy });
    expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
  }
  await m.says(other, OWN.slice(0, 1), paused);
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("a paused machine says nothing of the same account on another one", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  for (const stopped of hosts) {
    const free = stopped === runner ? other : runner;
    await m.says(stopped, OWN, paused);
    await m.says(free, [...OWN.slice(0, 1), ...SPENT.slice(1)]);
    expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
    await m.says(free, SPENT);
    expect((await m.ask()).reply).toMatchObject(admitted);
  }
});

test("a stand-in waits for an own account with a running, ended or failed launch", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  const spent = account("Oak", { limitUntilMs: m.clock.ms + HOUR });
  await m.says(runner, [spent]);
  await m.says(other, [account("Cedar")]);
  const running = await m.start(other, on("Cedar"));
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
  // Its attempt goes on, and may start the next agent on the free account.
  await m.exit(running);
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));

  const failed = await m.ask(other, "Cedar");
  expect(await m.consume(failed)).toMatchObject({ ok: true });
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
  expect(
    await m.hub.settleEffect(
      {
        ...failed.base,
        reservationId: failed.id,
        invocationId: failed.id,
        nowMs: m.clock.ms,
        id: "refused",
        idempotencyKey: "refused",
      },
      {
        resolution: "definite-refusal",
        refusalProof: {
          kind: "launch-spawn-failed",
          refusedAtMs: m.clock.ms,
          reason: "no such program",
        },
      },
    ),
  ).toMatchObject({ ok: true, state: "definite-refusal" });
  expect((await m.ask()).reply).toEqual(waitsFor("Cedar"));
});

test("an own account whose provider may not do the work leaves it to the stand-in", async () => {
  using f = recoveryFixture();
  using m = await standInHub(f);
  const spent = account("Oak", { limitUntilMs: m.clock.ms + HOUR });
  await m.says(other, [spent]);
  const says = (provider: Budget["provider"], pickup?: string[]) =>
    m.says(
      runner,
      [account("Cedar", { provider, models: ["model-z"] })],
      pickup
        ? ({
            runnerProviderRoutes: [
              { repo: REPO, pickup, repair: [], followup: [], review: [] },
            ],
          } as object)
        : {},
    );
  // The Hub can't tell which models a piece of work may use.
  await says("anthropic");
  expect((await m.askInRepo()).reply).toEqual(waitsFor("Cedar"));
  await says("anthropic", ["anthropic"]);
  expect((await m.askInRepo()).reply).toEqual(waitsFor("Cedar"));
  await says("anthropic", ["openai"]);
  const launch = await m.askInRepo();
  expect(launch.reply).toMatchObject(admitted);
  expect(m.whyOf(launch)).toEqual(
    standsIn("Cedar may not do this work, Oak is at its limit"),
  );
  const policy = await m.hub.recordRepoProviderPolicy(REPO, ["openai"], 1);
  expect(policy).toMatchObject({ ok: true });
  await says("anthropic");
  expect((await m.askInRepo()).reply).toMatchObject(admitted);
  // No enrolled host's grant names this repository.
  expect((await m.askInRepo(runner, "example/else")).reply).toMatchObject(
    admitted,
  );
  // This name covers several providers of the policy.
  await says("other", ["openrouter"]);
  expect((await m.askInRepo()).reply).toEqual(waitsFor("Cedar"));
});
