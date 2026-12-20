import { expect, test } from "bun:test";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import {
  accepted,
  assignment,
  branch,
  unchanged,
} from "./hub-storage-fixture.ts";
import {
  chainLink,
  consumeLink,
  open,
  recoveryFixture,
  reservationId,
  reserveLaunch,
} from "./hub-storage-recovery-fixture.ts";

const started = {
  resolution: "confirmed-applied",
  appliedProof: {
    kind: "launch-started",
    workerRunId: "run",
    startedAtMs: 201,
  },
} as const;
const exited = {
  resolution: "confirmed-applied",
  appliedProof: {
    kind: "launch-exited",
    workerRunId: "run",
    exitCode: 0,
    zeroLiveProcesses: true,
    exitedAtMs: 202,
  },
} as const;
const unproven = {
  ok: false,
  code: "reconciliation-proof-invalid",
  status: 409,
} as const;
const head = "5".repeat(40);
const push = {
  repo: "sample/widgets",
  branch: "topic",
  expectedHeadSha: null,
  expectedNewHeadSha: head,
  patchDigest: `sha256:${"4".repeat(64)}`,
  bindingAuthorityGeneration: 1,
};
const second = { reservation: "c".repeat(32), invocation: "d".repeat(32) };

type Hub = Awaited<ReturnType<typeof open>>;
type Consume = Awaited<ReturnType<typeof reserveLaunch>>;

const keyed = (consume: Consume, key: string) => ({
  ...consume,
  id: key,
  idempotencyKey: key,
});

function reserve(
  hub: Hub,
  consume: Consume,
  effect:
    | { effectKind: "git.push"; target: typeof push }
    | { effectKind: "launch"; target: object },
) {
  const asked = {
    ...effect,
    workId: consume.workId,
    attempt: consume.attempt,
  } as Parameters<typeof effectDigest>[0];
  return hub.reserveEffect({
    ...keyed(consume, "reserve-second"),
    ...asked,
    reservationId: second.reservation,
    effectDigest: effectDigest(asked),
    evidenceDeadlineAtMs: 890,
  });
}

test("a launch settles only through its own start and exit", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  expect(await hub.settleEffect(keyed(consume, "early"), started)).toEqual(
    expect.objectContaining({ ok: false, code: "not-found" }),
  );
  expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
  expect(await hub.settleEffect(keyed(consume, "e0"), exited)).toEqual(
    unproven,
  );
  expect(await hub.settleEffect(keyed(consume, "s"), started)).toEqual({
    ...accepted,
    state: "running",
  });
  // The lost answer is given again, and a changed report is another request.
  expect(await hub.settleEffect(keyed(consume, "s"), started)).toEqual({
    ...unchanged,
    state: "running",
  });
  expect(await hub.settleEffect(keyed(consume, "s"), exited)).toMatchObject({
    code: "key-reused",
  });
  expect(hub.effectStatus(reservationId)).toMatchObject({
    state: "running",
    exclusivityHeld: true,
  });
  const { appliedProof } = exited;
  for (const [key, change] of [
    ["e1", { workerRunId: "another" }],
    [
      "e2",
      {
        reviewPageResult: {
          assignmentDigest: `sha256:${"1".repeat(64)}`,
          resultDigest: `sha256:${"2".repeat(64)}`,
        },
      },
    ],
  ] as const)
    expect(
      await hub.settleEffect(keyed(consume, key), {
        ...exited,
        appliedProof: { ...appliedProof, ...change },
      }),
    ).toEqual(unproven);
  expect(await hub.settleEffect(keyed(consume, "e"), exited)).toEqual({
    ...accepted,
    state: "settled",
  });
  expect(hub.effectStatus(reservationId)).toMatchObject({
    state: "settled",
    exclusivityHeld: false,
  });
  // Its targets are free again, and still nothing launches a second time.
  expect(
    await reserve(hub, consume, {
      effectKind: "launch",
      target: {
        workflow: "pickup",
        model: "other",
        workspaceDigest: push.patchDigest,
        bindingAuthorityGeneration: 1,
      },
    }),
  ).toMatchObject({ ok: false, code: "effect-forbidden" });
  expect(
    await reserve(hub, consume, { effectKind: "git.push", target: push }),
  ).toMatchObject(accepted);
});

test("a push is applied only at the commit it reserved, and refused only by the forge", async () => {
  for (const refused of [false, true]) {
    using f = recoveryFixture();
    using hub = await open(f);
    const consume = await reserveLaunch(hub);
    expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
    await hub.settleEffect(keyed(consume, "s"), started);
    await hub.settleEffect(keyed(consume, "e"), exited);
    expect(
      await reserve(hub, consume, { effectKind: "git.push", target: push }),
    ).toMatchObject(accepted);
    f.db.run(
      `UPDATE attempt SET patch_digest='${push.patchDigest}',proposal='{}'`,
    );
    const link = chainLink(
      2,
      consumeLink(consume).entryDigest,
      "consume-pending",
      second.reservation,
      second.invocation,
    );
    const pushing = {
      ...consume,
      id: "consume-push",
      reservationId: second.reservation,
      invocationId: second.invocation,
      journalTipSeq: 2,
      journalTipDigest: link.entryDigest,
      anchorExtension: [link],
      patchDigest: push.patchDigest,
    };
    expect(await hub.consumeEffect(pushing)).toMatchObject(accepted);
    const at = (observedCommitSha: string) =>
      ({
        resolution: "confirmed-applied",
        appliedProof: {
          kind: "git-push-applied",
          observedCommitSha,
          observedAtMs: 203,
        },
      }) as const;
    const no = (kind: "git-lease-rejected" | "launch-spawn-failed") =>
      ({
        resolution: "definite-refusal",
        refusalProof: { kind, refusedAtMs: 203, reason: "refused" },
      }) as const;
    expect(
      await hub.settleEffect(keyed(pushing, "p0"), at("6".repeat(40))),
    ).toEqual(unproven);
    expect(
      await hub.settleEffect(keyed(pushing, "p1"), no("launch-spawn-failed")),
    ).toEqual(unproven);
    expect(
      await hub.settleEffect(
        keyed(pushing, "p2"),
        refused ? no("git-lease-rejected") : at(head),
      ),
    ).toEqual({
      ...accepted,
      state: refused ? "definite-refusal" : "confirmed-applied",
    });
    expect(hub.effectStatus(second.reservation)?.exclusivityHeld).toBe(false);
  }
});

test("an abandoned reservation frees its target and fences a late consume", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  const abandon = keyed(consume, "abandon");
  expect(await hub.abandonEffect({ ...abandon, hostId: "other" })).toEqual(
    expect.objectContaining({ ok: false }),
  );
  expect(await hub.abandonEffect(abandon)).toEqual(accepted);
  expect(await hub.abandonEffect(abandon)).toEqual(unchanged);
  expect(await hub.consumeEffect(consume)).toMatchObject({
    code: "lease-lost",
  });
  expect(
    await reserve(hub, consume, { effectKind: "git.push", target: push }),
  ).toMatchObject(accepted);
});

test("a consumed effect cannot be abandoned", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
  expect(await hub.abandonEffect(keyed(consume, "abandon"))).toMatchObject({
    code: "already-consumed",
  });
  expect(hub.effectStatus(reservationId)?.exclusivityHeld).toBe(true);
});

test("a reservation that expired unconsumed holds its target no longer", async () => {
  using f = recoveryFixture();
  let clock = 220;
  using hub = await open(f, { now: () => clock });
  const consume = await reserveLaunch(hub, 200_000);
  const next = { effectKind: "git.push", target: push } as const;
  expect(await reserve(hub, consume, next)).toMatchObject({
    code: "exclusive-target-conflict",
  });
  // The grant outlives the reservation's minute.
  clock = 60_220;
  const asked = { ...next, workId: consume.workId, attempt: 1 };
  expect(
    await hub.reserveEffect({
      ...keyed(consume, "after"),
      ...asked,
      reservationId: second.reservation,
      effectDigest: effectDigest(asked),
      evidenceDeadlineAtMs: 190_000,
    }),
  ).toMatchObject(accepted);
  expect(hub.effectStatus(reservationId)?.state).toBe("abandoned");
});

test("a fence settles only the launch whose runtime handle it names", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
  const fence = (handle: string) =>
    ({
      resolution: "confirmed-absent",
      absenceEvidence: {
        kind: "runtime-fence",
        previousIncarnation: consume.boot,
        currentIncarnation: consume.boot,
        workerRunId: "run",
        runtimeHandleId: `cgroup:${handle}`,
        fenceKind: "cgroup-exited",
        observedProcesses: 0,
        terminalExitObservedAtMs: 201,
        checkedAtMs: 202,
      },
    }) as const;
  expect(
    await hub.settleEffect(keyed(consume, "f0"), fence(second.invocation)),
  ).toEqual(unproven);
  expect(hub.effectStatus(reservationId)?.exclusivityHeld).toBe(true);
  expect(
    await hub.settleEffect(keyed(consume, "f1"), fence(consume.invocationId)),
  ).toEqual({ ...accepted, state: "confirmed-absent" });
  expect(
    await reserve(hub, consume, {
      effectKind: "launch",
      target: {
        workflow: "pickup",
        model: "other",
        workspaceDigest: push.patchDigest,
        bindingAuthorityGeneration: 1,
      },
    }),
  ).toMatchObject({ ok: false, code: "effect-forbidden" });
});

test("an attempt has one launch under way, whichever targets it holds", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  // As if the first launch had asked for its other target alone.
  const branchHeldBy = (reservation: string | null) =>
    f.db.run(
      "UPDATE exclusive_target SET reservation=? WHERE resource_kind='branch'",
      [reservation],
    );
  const asked = {
    effectKind: "launch",
    workId: consume.workId,
    attempt: consume.attempt,
    target: {
      workflow: "pickup",
      model: "other",
      workspaceDigest: push.patchDigest,
      bindingAuthorityGeneration: 1,
    },
  } as const;
  const another = {
    ...asked,
    reservationId: second.reservation,
    effectDigest: effectDigest(asked),
    evidenceDeadlineAtMs: 890,
    exclusiveTargets: [branch],
  };
  branchHeldBy(null);
  expect(
    await hub.reserveEffect({ ...keyed(consume, "r1"), ...another }),
  ).toMatchObject({ code: "effect-forbidden" });
  branchHeldBy(reservationId);
  expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
  branchHeldBy(null);
  expect(
    await hub.reserveEffect({ ...keyed(consume, "r2"), ...another }),
  ).toMatchObject({ code: "effect-forbidden" });
});

test("an attempt that claimed no branch pushes to none", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  expect(await hub.abandonEffect(keyed(consume, "abandon"))).toEqual(accepted);
  f.db.run("DELETE FROM exclusive_target WHERE resource_kind='branch'");
  expect(
    await reserve(hub, consume, { effectKind: "git.push", target: push }),
  ).toMatchObject({ ok: false, code: "effect-forbidden" });
});

test("settling the last open effect lets the terminal attempt's issue be claimed again", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
  expect(
    await hub.settleEffect(keyed(consume, "start"), started),
  ).toMatchObject(accepted);
  f.db.run("UPDATE attempt SET terminal='failed'");
  f.db.run("UPDATE work_order SET remaining=1");
  const row = f.db
    .query<{ payload: string }, []>("SELECT payload FROM offer")
    .get();
  const { inputs } = JSON.parse(row?.payload ?? "{}");
  const input = {
    ...consume,
    offerId: "next",
    evaluation: 2,
    evaluationGeneration: 2,
    target: "target",
    evidenceRevision: 1,
    remaining: 1,
    expiresAtMs: 900,
    targets: [branch, assignment],
    inputs,
  };
  expect(await hub.recordWorkOffer(input)).toMatchObject(accepted);
  const claim = {
    ...input,
    id: "reclaim",
    idempotencyKey: "reclaim",
    leaseId: "next-lease",
  };
  expect(await hub.claimWork(claim)).toMatchObject({
    ok: false,
    code: "exclusive-target-conflict",
  });
  expect(await hub.settleEffect(keyed(consume, "exit"), exited)).toMatchObject(
    accepted,
  );
  expect(await hub.claimWork(claim)).toMatchObject({
    ok: true,
    value: { attempt: 2 },
  });
});

test("an escalated effect leaves only by its own strong proof or the owner's fitting decision", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
  const { invocationId } = consume;
  const verified = { externalCheckSummary: "The host shows no worker." };
  const decision = {
    reservationId,
    invocationId,
    operatorId: "owner",
    decision: "applied",
    targetRef: "killed",
    ...verified,
  } as const;
  // Only an effect that its host gave up waits for a decision.
  expect(await hub.resolveEffect(decision)).toEqual(unproven);
  expect(
    await hub.escalateEffect({ ...keyed(consume, "up"), reason: "crash" }),
  ).toMatchObject(accepted);
  expect(hub.escalatedEffects()).toEqual([reservationId]);
  for (const [key, weak] of [
    ["w0", started],
    ["w1", exited],
    [
      "w2",
      {
        resolution: "definite-refusal",
        refusalProof: {
          kind: "launch-spawn-failed",
          refusedAtMs: 203,
          reason: "refused",
        },
      },
    ],
  ] as const)
    expect(await hub.settleEffect(keyed(consume, key), weak)).toMatchObject({
      ok: false,
      code: "escalation-required",
    });
  for (const wrong of [
    { ...decision, invocationId: second.invocation },
    { ...decision, externalCheckSummary: " " },
    {
      ...decision,
      decision: "absent",
      senderExclusionProof: "The host is off.",
      destinationExclusionProof: "Nothing runs.",
    },
  ] as const)
    expect(await hub.resolveEffect(wrong)).toEqual(unproven);
  expect(hub.effectStatus(reservationId)).toMatchObject({
    state: "escalated",
    exclusivityHeld: true,
  });
  // Nothing can check a merge that no host may make yet, so none is named.
  const kind = (is: string) =>
    f.db.run("UPDATE effect SET effect_kind=?", [is]);
  kind("pr.merge");
  expect(await hub.resolveEffect({ ...decision, targetRef: head })).toEqual(
    unproven,
  );
  kind("launch");
  expect(await hub.resolveEffect(decision)).toEqual(accepted);
  expect(hub.escalatedEffects()).toEqual([]);
  expect(hub.describedEffect(reservationId)).toMatchObject({
    state: "operator-resolved",
    reason: "crash",
    operatorDecision: {
      appliedEvidence: { proofKind: "runtime-exit", targetRef: "killed" },
    },
  });
  // The attempt goes on without a second launch.
  expect(
    await reserve(hub, consume, {
      effectKind: "launch",
      target: {
        workflow: "pickup",
        model: "other",
        workspaceDigest: push.patchDigest,
        bindingAuthorityGeneration: 1,
      },
    }),
  ).toMatchObject({ ok: false, code: "effect-forbidden" });
  expect(
    await reserve(hub, consume, { effectKind: "git.push", target: push }),
  ).toMatchObject(accepted);
});
