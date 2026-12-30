import { strict as assert } from "node:assert";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { MAX_TRIES } from "../../packages/dispatcher/src/effects/ledger.ts";
import {
  EnrollmentFailure,
  HubRefusal,
} from "../../packages/protocol/src/enrollment-failure.ts";
import {
  enrollmentScratch,
  joinUntilAnswered,
  openHost,
  openHub,
} from "./hub-enrollment-fixture.ts";
import {
  attemptOnHub,
  claimed,
  exited,
  launch,
  launched,
  opened,
  openLedger,
  PATCH,
  pullRequest,
  push,
  pushed,
  recordProposal,
} from "./hub-effects-fixture.ts";

const applied = <Proof>(proof: Proof) => ({
  state: "applied" as const,
  proof,
  reported: true,
});
const refusal = (code: string) => expect.objectContaining({ code });

test("the ledger's signed write rechecks the owner lease between reservation and consumption", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const enrollment = await host.join();
  const nowMs = scratch.clock.now();
  const ttl = 1_000;
  const leaseId = "9".repeat(32);
  const repo = push.target.repo;
  const grant = await hub.hub.grantOwnerLease({
    hostId: enrollment.hostId,
    boot: enrollment.incarnation,
    grantRevision: enrollment.grantRevision,
    authorityGeneration: 1,
    id: "owner-acquire",
    idempotencyKey: "owner-acquire",
    repository: repo,
    leaseId,
    nowMs,
    expiresAtMs: nowMs + ttl,
  });
  assert(grant.ok);
  const ownerDuty = {
    repo,
    ownerLeaseId: leaseId,
    ownerGeneration: grant.value.ownerGeneration,
  };
  const lease = await claimed(
    hub,
    enrollment,
    nowMs,
    "duty:write",
    undefined,
    undefined,
    ownerDuty,
  );
  recordProposal(hub, lease);
  const proof = {
    ownerLeaseId: leaseId,
    ownerGeneration: ownerDuty.ownerGeneration,
  };
  let reserved = false;
  let refused: string | undefined;
  let sent = false;
  using ledger = openLedger(
    join(scratch.directory, "host"),
    "hub",
    scratch.clock.now,
    {
      wrap: (client) => ({
        ...client,
        async reserve(request, signal) {
          expect(request).toMatchObject(proof);
          const answer = await client.reserve(request, signal);
          reserved = true;
          return answer;
        },
        async consume(request) {
          expect(request).toMatchObject(proof);
          scratch.advance(ttl);
          try {
            return await client.consume(request);
          } catch (error) {
            if (error instanceof HubRefusal) refused = error.code;
            throw error;
          }
        },
      }),
    },
  );
  await ledger.perform(lease, push, async () => {
    sent = true;
    return { applied: pushed };
  });
  expect({ reserved, refused, sent }).toEqual({
    reserved: true,
    refused: "lease-expired",
    sent: false,
  });
});

const BARRED =
  "Account Cedar may not pay for work here until the administrator allows it in Jig's setting payer";

test("a launch whose payer is taken out after its reservation is told so and starts nothing", async () => {
  using scratch = enrollmentScratch();
  const paying = new Set(["Cedar"]);
  await using hub = await openHub(scratch, "hub", {
    payingAccounts: { own: paying, standIns: new Set() },
  });
  const host = openHost(scratch, hub);
  const enrollment = await host.join();
  const lease = await claimed(hub, enrollment, scratch.clock.now());
  let refused: HubRefusal | undefined;
  let sent = false;
  using ledger = openLedger(
    join(scratch.directory, "host"),
    "hub",
    scratch.clock.now,
    {
      wrap: (client) => ({
        ...client,
        async consume(request) {
          paying.delete("Cedar");
          try {
            return await client.consume(request);
          } catch (error) {
            if (error instanceof HubRefusal) refused = error;
            throw error;
          }
        },
      }),
    },
  );
  const route = { runner: "sample", account: "Cedar" };
  const outcome = await ledger.perform(
    lease,
    { ...launch, target: { ...launch.target, route } },
    async () => {
      sent = true;
      return { applied: launched };
    },
  );
  // The code is the one with which every host passes an account over.
  expect(outcome).toMatchObject({
    state: "not-started",
    code: "budget-exhausted",
    reason: BARRED,
    retryMs: 3_600_000,
    reported: true,
  });
  expect(refused?.message).toBe(BARRED);
  expect(sent).toBe(false);
});

test("one attempt launches, pushes and opens its pull request, each once", async () => {
  await using on = await attemptOnHub();
  const { lease, destination } = on;
  using ledger = on.open();
  const make = {
    launch: async () => {
      destination.send("launch");
      return { applied: launched };
    },
    push: async () => {
      destination.send("push");
      return { applied: pushed };
    },
    open: async () => {
      destination.send("open");
      return { applied: opened };
    },
  };
  expect(await ledger.perform(lease, launch, make.launch)).toEqual({
    state: "running",
    proof: launched,
    reported: true,
  });
  // The worker still runs, so nothing of its attempt may be published.
  expect(await ledger.perform(lease, push, make.push)).toMatchObject({
    state: "not-started",
    code: "exclusivity-held",
  });
  await expect(
    ledger.exited(lease.workId, lease.attempt, {
      ...exited,
      workerRunId: "another",
    }),
  ).rejects.toEqual(refusal("out-of-order"));
  // It is said again when the disk refused what followed the first time.
  for (let times = 0; times < 2; times += 1)
    expect(await ledger.exited(lease.workId, lease.attempt, exited)).toEqual(
      applied(exited),
    );
  expect(await ledger.perform(lease, push, make.push)).toEqual(applied(pushed));
  expect(await ledger.perform(lease, pullRequest, make.open)).toEqual(
    applied(opened),
  );
  // Asked again, each answers from the ledger.
  expect(await ledger.perform(lease, launch, make.launch)).toEqual(
    applied(exited),
  );
  expect(await ledger.perform(lease, push, make.push)).toEqual(applied(pushed));
  expect(await ledger.perform(lease, pullRequest, make.open)).toEqual(
    applied(opened),
  );
  expect(destination.sent()).toEqual(["launch", "push", "open"]);
  expect(
    ledger
      .history(lease.workId, lease.attempt)
      .filter(({ step }) => step === "applied")
      .map(({ reservationId }) => on.hub.hub.effectStatus(reservationId ?? "")),
  ).toMatchObject([
    { state: "settled", exclusivityHeld: false },
    { state: "confirmed-applied", exclusivityHeld: false },
    { state: "confirmed-applied", exclusivityHeld: false },
  ]);
});

/** What the host knows after a kill at each point, and what it did by then. */
const kills = [
  ["before reserve", "not-started", 0],
  ["after reserve", "not-started", 0],
  ["before status", "not-started", 0],
  ["before consume", "not-started", 0],
  ["after consume", "not-started", 0],
  ["before sending", "uncertain", 0],
  ["after sending", "applied", 1],
  ["before reconcile", "applied", 1],
  ["after reconcile", "applied", 1],
] as const;

for (const [point, state, sentBefore] of kills)
  test(`a push killed ${point} is ${state} and never repeated by itself`, async () => {
    await using on = await attemptOnHub({ realTime: true });
    const { lease, destination } = on;
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "hub-effects-child.ts"),
        on.directory,
        JSON.stringify(lease),
        JSON.stringify(push),
        point,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    await child.exited;
    expect([child.signalCode, await new Response(child.stderr).text()]).toEqual(
      ["SIGKILL", ""],
    );
    expect(destination.sent()).toHaveLength(sentBefore);

    using ledger = on.open({
      observe: () =>
        destination.sent().length > 0 ? { applied: pushed } : undefined,
    });
    const found = await ledger.recover();
    expect(found).toMatchObject([{ outcome: { state, reported: true } }]);
    expect(destination.sent()).toHaveLength(sentBefore);
    // What nothing proves is looked up again, and never sent again.
    expect(await ledger.recover()).toHaveLength(state === "uncertain" ? 1 : 0);
    const [first] = ledger.history(lease.workId, lease.attempt);
    if (first?.reservationId)
      expect(on.hub.hub.effectStatus(first.reservationId)).toMatchObject(
        {
          "not-started": { exclusivityHeld: false },
          uncertain: { state: "escalated", exclusivityHeld: true },
          applied: { state: "confirmed-applied", exclusivityHeld: false },
        }[state],
      );

    const again = await ledger.perform(lease, push, async () => {
      destination.send("git.push");
      return { applied: pushed };
    });
    expect(again.state).toBe(state === "uncertain" ? "uncertain" : "applied");
    expect(destination.sent()).toHaveLength(state === "uncertain" ? 0 : 1);
  });

test("a launch whose dispatcher was killed is found running, and its exit settles it", async () => {
  await using on = await attemptOnHub();
  {
    using ledger = on.open();
    await ledger.perform(on.lease, launch, async () => ({ applied: launched }));
  }
  let ended = false;
  using ledger = on.open({
    observe: () => ({
      applied: ended ? exited : { ...exited, workerRunId: "another" },
    }),
  });
  expect(await ledger.recover()).toMatchObject([
    { outcome: { state: "running" } },
  ]);
  ended = true;
  expect(await ledger.recover()).toMatchObject([
    { outcome: { state: "applied", proof: exited, reported: true } },
  ]);
  expect(await ledger.recover()).toEqual([]);
});

test("a killed dispatcher's launch is seen ended on the machine alone, and the Hub hears of it later", async () => {
  await using on = await attemptOnHub();
  {
    using ledger = on.open();
    await ledger.perform(on.lease, launch, async () => ({ applied: launched }));
  }
  let ended = false;
  const asked: unknown[] = [];
  const { workId, attempt } = on.lease;
  {
    const away = (request: unknown) => {
      asked.push(request);
      return Promise.reject(new EnrollmentFailure("hub-unreachable", "away"));
    };
    using ledger = on.open({
      observe: () => (ended ? { applied: exited } : undefined),
      wrap: () => ({
        reserve: away,
        consume: away,
        status: away,
        abandon: away,
        reconcile: away,
        sentText: away,
        escalate: away,
      }),
    });
    expect(await ledger.lookForLaunchEnd(workId, attempt)).toBe(false);
    ended = true;
    expect(await ledger.lookForLaunchEnd(workId, attempt)).toBe(true);
    expect(await ledger.lookForLaunchEnd(workId, attempt)).toBe(true);
    expect(ledger.launchEnded(workId, attempt)).toBe(true);
    expect(asked).toEqual([]);
  }
  using ledger = on.open();
  expect(await ledger.recover()).toMatchObject([
    { outcome: { state: "applied", proof: exited, reported: true } },
  ]);
});

test("a launch is seen ended while the ledger waits for a Hub that does not answer", async () => {
  await using on = await attemptOnHub();
  {
    using ledger = on.open();
    await ledger.perform(on.lease, launch, async () => ({ applied: launched }));
  }
  let ended = false;
  const { promise: waits, resolve } = Promise.withResolvers<void>();
  using ledger = on.open({
    observe: () => (ended ? { applied: exited } : undefined),
    wrap: (hub) => ({
      ...hub,
      reconcile() {
        resolve();
        return new Promise(() => undefined);
      },
    }),
  });
  void ledger.recover();
  await waits;
  ended = true;
  const { workId, attempt } = on.lease;
  expect(await ledger.lookForLaunchEnd(workId, attempt)).toBe(true);
});

for (const own of [true, false])
  test(`a launch that may have started is ${own ? "settled by a later incarnation's fence around its processes" : "uncertain when the fence stands around another's"}`, async () => {
    await using on = await attemptOnHub();
    const { incarnation } = on.enrollment;
    const tryLaunch = async () => {
      on.destination.send("launch");
      throw new Error("no answer from the worker");
    };
    {
      using ledger = on.open();
      expect(await ledger.perform(on.lease, launch, tryLaunch)).toMatchObject({
        state: "uncertain",
        reported: true,
      });
    }
    await on.host.restart();
    const { incarnation: current } = on.host.state.current();
    using ledger = on.open({
      observe: ({ invocationId }) => ({
        fenced: {
          kind: "runtime-fence",
          previousIncarnation: incarnation,
          currentIncarnation: current,
          workerRunId: "run-1",
          runtimeHandleId: `cgroup:${own ? invocationId : "f".repeat(32)}`,
          fenceKind: "cgroup-exited",
          observedProcesses: 0,
          terminalExitObservedAtMs: 1,
          checkedAtMs: 2,
        },
      }),
    });
    for (const _ of [1, 2])
      expect(await ledger.perform(on.lease, launch, tryLaunch)).toMatchObject({
        state: own ? "absent" : "uncertain",
        reported: true,
      });
    expect(on.destination.sent()).toEqual(["launch"]);
  });

test("an effect that keeps failing waits for a person, also after a restart", async () => {
  await using on = await attemptOnHub();
  let tries = 0;
  const refuse = async () => {
    tries += 1;
    return {
      refused: {
        kind: "git-lease-rejected",
        refusedAtMs: 1,
        reason: "the branch moved",
      },
    } as const;
  };
  for (let each = 0; each < MAX_TRIES; each += 1) {
    using ledger = on.open();
    expect(await ledger.perform(on.lease, push, refuse)).toMatchObject({
      state: "refused",
      reported: true,
    });
  }
  using ledger = on.open();
  for (const _ of [1, 2])
    expect(await ledger.perform(on.lease, push, refuse)).toEqual({
      state: "waiting-for-person",
      tries: MAX_TRIES,
    });
  expect(tries).toBe(MAX_TRIES);
});

test("a proof that the Hub does not take is reported as uncertain", async () => {
  await using on = await attemptOnHub();
  using ledger = on.open();
  const elsewhere = { ...pushed, observedCommitSha: "6".repeat(40) };
  expect(
    await ledger.perform(on.lease, push, async () => ({ applied: elsewhere })),
  ).toEqual({ state: "uncertain", code: "proof-refused", reported: true });
  const [{ reservationId } = assert.fail()] = ledger.history("work-1", 1);
  expect(on.hub.hub.effectStatus(reservationId ?? "")).toMatchObject({
    state: "escalated",
    exclusivityHeld: true,
  });
});

test("a Hub that cannot be reached uses up no try", async () => {
  await using on = await attemptOnHub();
  let down = true;
  const unreachable = () =>
    Promise.reject(new EnrollmentFailure("hub-unreachable", "no answer"));
  using ledger = on.open({
    wrap: (hub) => ({
      ...hub,
      reserve: (payload) => (down ? unreachable() : hub.reserve(payload)),
    }),
  });
  for (let each = 0; each <= MAX_TRIES; each += 1)
    expect(
      await ledger.perform(on.lease, push, () => assert.fail()),
    ).toMatchObject({ state: "not-started", code: "never-reserved" });
  down = false;
  expect(
    await ledger.perform(on.lease, push, async () => ({ applied: pushed })),
  ).toEqual(applied(pushed));
});

test("a Hub that names no journal entry in its status still gets the write", async () => {
  await using on = await attemptOnHub();
  using ledger = on.open({
    wrap: (hub) => ({
      ...hub,
      async status(payload) {
        const { lastAnchoredJournalSeq: _seq, ...status } =
          await hub.status(payload);
        return status;
      },
    }),
  });
  expect(
    await ledger.perform(on.lease, push, async () => ({ applied: pushed })),
  ).toEqual(applied(pushed));
});

test("the Hub refuses what an attempt may not do", async () => {
  await using on = await attemptOnHub();
  using ledger = on.open();
  const { lease } = on;
  const request = (change: object) =>
    ledger.perform(
      lease,
      { ...push, target: { ...push.target, ...change } },
      () => assert.fail("nothing may be handed over"),
    );
  expect(await request({ repo: "sample/other" })).toMatchObject({
    code: "outside-scope",
  });
  expect(await request({ branch: "main" })).toMatchObject({
    code: "effect-forbidden",
  });
  const bodyDigest = PATCH;
  const bindingAuthorityGeneration = 1;
  const { repo } = push.target;
  for (const effect of [
    {
      effectKind: "tracker.write",
      target: {
        sourceInstanceId: "any-tracker",
        itemId: "any-item",
        action: "assign",
        assignee: null,
        bodyDigest,
        bindingAuthorityGeneration,
      },
    },
    {
      effectKind: "forge.write",
      target: {
        action: "comment",
        repo,
        prNumber: 1,
        bodyDigest,
        bindingAuthorityGeneration,
      },
    },
    {
      effectKind: "pr.merge",
      target: {
        repo,
        prNumber: 1,
        expectedHeadSha: "1".repeat(40),
        baseSha: "2".repeat(40),
        mergeMethod: "squash",
        bindingAuthorityGeneration,
      },
    },
  ] as const)
    expect(
      await ledger.perform(lease, effect, () => assert.fail()),
    ).toMatchObject({ state: "not-started", code: "effect-forbidden" });
});

test("a Jira pickup makes both statuses and both comments once each, in slots of their own", async () => {
  const [site, project, itemId] = ["jira.site-1", "10000", "10042"];
  await using on = await attemptOnHub({
    workId: `issue:${site}:${project}:${itemId}`,
  });
  let reserved = 0;
  using ledger = on.open({
    wrap: (hub) => ({
      ...hub,
      reserve: (...asked) => {
        reserved += 1;
        return hub.reserve(...asked);
      },
    }),
  });
  const { lease, destination } = on;
  const proof = {
    kind: "tracker-write-applied",
    trackerRevision: 5,
    observedAtMs: 1,
  } as const;
  type Tracker = Extract<
    Parameters<typeof ledger.perform>[1],
    { effectKind: "tracker.write" }
  >;
  const write = (
    change: { action: string } & Record<string, unknown>,
    bodyDigest = PATCH,
  ) =>
    ledger.perform(
      lease,
      {
        effectKind: "tracker.write",
        target: {
          sourceInstanceId: site,
          itemId,
          bodyDigest,
          bindingAuthorityGeneration: 1,
          ...change,
        },
      } as Tracker,
      async () => {
        destination.send(change.action);
        return { applied: proof };
      },
    );
  const claim = [
    { action: "assign", assignee: "557058:ours" },
    { action: "state-transition", targetState: "In Progress" },
    { action: "comment" },
  ];
  const publication = [
    { action: "park-issue", targetState: "In Review", removeLabels: [] },
    { action: "operator-comment" },
  ];
  const forbidden = { state: "not-started", code: "effect-forbidden" };
  for (const one of claim) expect(await write(one)).toEqual(applied(proof));
  for (const one of publication)
    expect(await write(one)).toMatchObject(forbidden);
  await ledger.perform(lease, launch, async () => ({ applied: launched }));
  await ledger.exited(lease.workId, lease.attempt, exited);
  await ledger.perform(lease, push, async () => ({ applied: pushed }));
  await ledger.perform(lease, pullRequest, async () => ({ applied: opened }));
  // Repeated, each is known; with another content, it is a second of its name.
  for (const _ of ["made", "repeated"])
    for (const one of [...claim, ...publication])
      expect(await write(one)).toEqual(applied(proof));
  const before = reserved;
  for (const one of [...claim, ...publication])
    expect(await write(one, `sha256:${"9".repeat(64)}`)).toMatchObject(
      forbidden,
    );
  // The ledger knows that by itself.
  expect(reserved).toBe(before);
  expect(destination.sent()).toEqual(
    [...claim, ...publication].map(({ action }) => action),
  );
});

test("another host neither sees nor settles an effect", async () => {
  await using on = await attemptOnHub();
  using ledger = on.open();
  await ledger.perform(on.lease, push, async () => ({ applied: pushed }));
  const [{ reservationId } = assert.fail()] = ledger.history("work-1", 1);
  assert(reservationId);
  const other = openHost(on.scratch, on.hub, "other");
  await joinUntilAnswered(other);
  using stranger = openLedger(
    join(on.scratch.directory, "other"),
    "hub",
    on.scratch.clock.now,
  );
  await expect(stranger.hub.status({ reservationId })).rejects.toEqual(
    refusal("not-found"),
  );
  await expect(
    stranger.hub.abandon({
      idempotencyKey: "abandon",
      reservationId,
      workId: "work-1",
      attempt: 1,
      reason: "host-shutdown",
    }),
  ).rejects.toEqual(refusal("not-found"));
});

test("one process holds the journal, and an older copy of it swears to nothing", async () => {
  await using on = await attemptOnHub();
  const path = join(on.directory, "effects.sqlite");
  const copy = join(on.directory, "copy.sqlite");
  {
    using ledger = on.open({
      wrap: (hub) => ({
        ...hub,
        async consume(payload) {
          const receipt = await hub.consume(payload);
          copyFileSync(path, copy);
          return receipt;
        },
        escalate: () =>
          Promise.reject(new EnrollmentFailure("hub-unreachable", "no answer")),
      }),
    });
    expect(() => on.open()).toThrow(refusal("held"));
    expect(
      await ledger.perform(on.lease, push, () =>
        Promise.reject(new Error("no answer from the forge")),
      ),
    ).toMatchObject({ state: "uncertain", reported: false });
  }
  // This copy knows of the consume and not of the hand-over after it.
  copyFileSync(copy, path);
  using ledger = on.open();
  // Counting on from here would make the copy look whole again.
  await expect(
    ledger.perform(on.lease, pullRequest, () => assert.fail()),
  ).rejects.toEqual(refusal("damaged"));
  expect(await ledger.recover()).toMatchObject([
    {
      outcome: {
        state: "uncertain",
        code: "local-journal-corrupt",
        reported: true,
      },
    },
  ]);
});

test("stale evidence at reserve or consume leaves all tries available", async () => {
  for (const phase of ["reserve", "consume"] as const) {
    await using on = await attemptOnHub();
    let stale = true;
    using ledger = on.open({
      wrap: (hub) => ({
        ...hub,
        reserve: (payload) =>
          hub.reserve(
            phase === "reserve" && stale
              ? { ...payload, expectedEvidenceRevision: 2 }
              : payload,
          ),
        consume: (payload) =>
          hub.consume(
            phase === "consume" && stale
              ? { ...payload, expectedEvidenceRevision: 2 }
              : payload,
          ),
      }),
    });
    for (let each = 0; each < MAX_TRIES; each += 1)
      expect(
        await ledger.perform(on.lease, push, () => assert.fail()),
      ).toMatchObject({
        state: "not-started",
        code: "stale-revision",
        reported: true,
      });
    stale = false;
    expect(
      await ledger.perform(on.lease, push, async () => ({ applied: pushed })),
    ).toEqual(applied(pushed));
  }
});

test("a draft checked after admission can yield without leaving an uncertain write", async () => {
  await using on = await attemptOnHub();
  const { lease, destination } = on;
  using ledger = on.open();
  await ledger.perform(lease, push, async () => ({ applied: pushed }));
  const send = async () => {
    destination.send("open");
    return { applied: opened };
  };
  await expect(
    ledger.perform(lease, pullRequest, send, async () => {
      throw new Error("The work is held");
    }),
  ).rejects.toThrow("The work is held");
  expect(destination.sent()).toEqual([]);
  const last = ledger.history(lease.workId, lease.attempt).at(-1);
  assert(last?.reservationId);
  expect(on.hub.hub.effectStatus(last.reservationId)).toMatchObject({
    state: "confirmed-absent",
    exclusivityHeld: false,
  });
  expect(await ledger.perform(lease, pullRequest, send)).toEqual(
    applied(opened),
  );
  expect(destination.sent()).toEqual(["open"]);
});
