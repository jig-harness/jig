import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import type {
  RecoveredHubStorage,
  WorkResult,
} from "../../packages/hub/src/storage/index.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import {
  accepted,
  branch,
  grant,
  observation,
  trusted,
  unchanged,
} from "./hub-storage-fixture.ts";
import {
  burnProof,
  chainLink,
  consumeLink,
  type Fixture,
  key,
  offerToRunner,
  open,
  recoveryFixture,
  reservationId,
  reserveLaunch,
  runner,
  target,
} from "./hub-storage-recovery-fixture.ts";

const patchDigest = `sha256:${"7".repeat(64)}`;
const usage = {
  inputTokens: 120,
  outputTokens: 30,
  tokenBreakdown: [
    {
      provider: "anthropic",
      model: "sample-model",
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 0,
      startedAtMs: 201,
      endedAtMs: 209,
    },
  ],
};
const proposal = {
  idempotencyKey: "proposal",
  workId: "work-order",
  attempt: 1,
  leaseId: "lease",
  resultKind: "proposal",
  outcome: "proposed",
  evidenceRevision: 1,
  patchDigest,
  usage,
  completedAtMs: 210,
} satisfies WorkResult;

function terminal(
  outcome: "completed" | "refused" | "failed" | "aborted",
): WorkResult {
  const { usage: _usage, ...reported } = proposal;
  return {
    ...reported,
    idempotencyKey: outcome,
    resultKind: "terminal",
    outcome,
  };
}

const report = (
  hub: RecoveredHubStorage,
  result: WorkResult,
  id: string = result.idempotencyKey,
) =>
  hub.recordWorkResult({
    hostId: runner.hostId,
    authorityGeneration: 1,
    nowMs: 220,
    id,
    result,
  });

async function claimed(hub: RecoveredHubStorage, workId?: string) {
  const claim = await offerToRunner(hub, runner, undefined, workId);
  expect(await hub.claimWork(claim)).toMatchObject(accepted);
  return claim;
}

const pushTarget = {
  repo: "sample/repository",
  branch: "topic",
  expectedHeadSha: null,
  expectedNewHeadSha: "4".repeat(40),
  patchDigest,
  bindingAuthorityGeneration: 1,
} as const;

function pushOf(claim: Awaited<ReturnType<typeof offerToRunner>>) {
  const effect = {
    effectKind: "git.push",
    workId: claim.workId,
    attempt: 1,
    target: pushTarget,
  } as const;
  return {
    ...claim,
    ...effect,
    id: "push",
    idempotencyKey: "push",
    reservationId,
    effectDigest: effectDigest(effect),
    exclusiveTargets: [branch],
    evidenceDeadlineAtMs: 890,
  };
}

/** The host's enrollment goes on under its new incarnation. */
async function restarted(
  f: Fixture,
  hub: RecoveredHubStorage,
  { boot, grantRevision }: { boot: string; grantRevision: number },
) {
  const next = {
    ...grant,
    subject: runner.hostId,
    revision: grantRevision,
    incarnation: boot,
  };
  for (const { incarnation, revision } of [grant, next])
    f.db.run(
      `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
        VALUES ('directory','enrollment','${runner.hostId}',${revision},'1',100,'{"boot":"${incarnation}","grantRevision":${revision}}')`,
    );
  expect(await hub.recordDirectoryGrant(next)).toEqual(accepted);
  expect(
    await hub.applyDirectoryGrant({ ...next, destination: "work" }),
  ).toEqual(accepted);
}

const attemptRow = (f: Fixture) =>
  f.db
    .query<
      {
        patch_digest: string | null;
        proposal: string | null;
        terminal: string | null;
      },
      []
    >("SELECT patch_digest,proposal,terminal FROM attempt")
    .get();
const targets = (f: Fixture) =>
  f.db.query("SELECT resource_kind FROM exclusive_target").all().length;
const reports = (f: Fixture) =>
  f.db.query("SELECT 1 FROM observation WHERE p='work'").all().length;

/** Commit and apply one more trusted read of the work's tracker item. */
async function readAgain(
  hub: RecoveredHubStorage,
  facts: {
    sourceRevision: number;
    observedAtMs?: number;
    issueLabels?: string[];
  },
  confirm = true,
) {
  const next = { ...observation, ...facts };
  expect(
    await hub.recordSourceObservation({
      ...trusted,
      kind: "tracker",
      observation: next,
    }),
  ).toEqual(accepted);
  if (!confirm) return;
  const input = hub.nextSourceInvalidation(
    trackerPartition(observation.sourceInstanceId),
  );
  if (!input) throw new Error("the read left nothing to apply");
  expect(await hub.applySourceInvalidation(input)).toEqual(accepted);
  expect(await hub.confirmSourceInvalidation(input, 215)).toEqual(accepted);
}

test("a proposal with its usage survives recovery and lets its patch be pushed", async () => {
  using f = recoveryFixture();
  const databasePath = join(f.dir, "backup.sqlite");
  f.db.query("VACUUM INTO ?").run(databasePath);
  using hub = await open(f);
  const claim = await claimed(hub);
  expect(await hub.reserveEffect(pushOf(claim))).toMatchObject(accepted);
  const tip = hub.burnTip(runner.hostId, runner.boot);
  const link = chainLink(1, tip.digest, "consume-pending");
  const consume = {
    ...claim,
    id: "consume",
    attempt: 1,
    reservationId,
    invocationId: link.invocationId,
    journalTipSeq: link.seq,
    journalTipDigest: link.entryDigest,
    anchorExtension: [link],
    patchDigest,
  };
  expect(await hub.consumeEffect(consume)).toMatchObject({
    ok: false,
    code: "proposal-mismatch",
  });
  expect(await report(hub, proposal)).toEqual({
    ...accepted,
    value: {
      workId: "work-order",
      attempt: 1,
      resultKind: "proposal",
      attemptClosed: false,
      recordedAtMs: 220,
    },
  });
  expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
  using restored = await open(
    { ...f, config: { ...f.config, databasePath } },
    { expectedFence: hub.fence, reason: "restore" },
  );
  expect(restored.serving()).toBe(true);
  using replayed = new Database(databasePath, { readonly: true });
  expect(attemptRow({ ...f, db: replayed })).toMatchObject({
    patch_digest: patchDigest,
    terminal: null,
  });
  expect(
    replayed
      .query(
        "SELECT provider,model,input_tokens,output_tokens,cache_read,cache_write FROM token_line",
      )
      .all(),
  ).toEqual([
    {
      provider: "anthropic",
      model: "sample-model",
      input_tokens: 120,
      output_tokens: 30,
      cache_read: 0,
      cache_write: null,
    },
  ]);
});

test("a repeated result gets its first answer and a changed one is refused", async () => {
  using f = recoveryFixture();
  let nowMs = 220;
  using hub = await open(f, { now: () => nowMs });
  await claimed(hub);
  const first = await report(hub, terminal("completed"));
  expect(first).toMatchObject({ ...accepted, value: { attemptClosed: true } });
  if (!first.ok) throw new Error(first.code);
  nowMs = 400;
  expect(await report(hub, terminal("completed"), "second-envelope")).toEqual({
    ...unchanged,
    value: first.value,
  });
  expect(
    await report(hub, { ...terminal("failed"), idempotencyKey: "completed" }),
  ).toMatchObject({ ok: false, code: "key-reused" });
  expect(reports(f)).toBe(1);
});

test("a terminal result closes the attempt and frees what it held", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const claim = await claimed(hub);
  expect(await hub.reserveEffect(pushOf(claim))).toMatchObject(accepted);
  expect(targets(f)).toBe(2);
  expect(await report(hub, terminal("failed"))).toMatchObject(accepted);
  expect(attemptRow(f)?.terminal).toBe("failed");
  expect(targets(f)).toBe(0);
  expect(hub.effectStatus(reservationId)?.state).toBe("abandoned");
  expect(
    f.db.query("SELECT evaluation,next_due FROM work_order").get(),
  ).toEqual({ evaluation: 2, next_due: 220 });
  expect(f.db.query("SELECT 1 FROM control_request").all()).toEqual([]);
});

test("an effect that may still act keeps the targets of a closed attempt", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject(accepted);
  expect(await report(hub, terminal("aborted"))).toMatchObject(accepted);
  expect(targets(f)).toBe(2);
  expect(hub.effectStatus(reservationId)?.state).toBe("possibly-started");
  expect(
    await hub.reconcileLocalBurn({
      ...consume,
      id: "settle-closed",
      idempotencyKey: "settle-closed",
      proof: burnProof(consumeLink(consume)).proof,
      publicKey: key.publicKey,
    }),
  ).toMatchObject(accepted);
  expect(targets(f)).toBe(0);
});

test("a refused result holds the work until a person releases it", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  await claimed(hub);
  expect(await report(hub, terminal("refused"))).toMatchObject(accepted);
  const held = await hub.decideViewerWork("look", (rows) => ({
    value: rows.workState("work-order"),
    keep: false,
  }));
  expect(held).toMatchObject({
    ok: true,
    value: { held: true, stopped: false, activeAttempt: null },
  });
});

test("a late result of a closed attempt is kept and changes nothing", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  await claimed(hub);
  expect(await report(hub, terminal("aborted"))).toMatchObject(accepted);
  const before = f.db.query("SELECT * FROM work_order").get();
  expect(await report(hub, proposal)).toMatchObject({
    ...accepted,
    value: { resultKind: "proposal", attemptClosed: true },
  });
  expect(await report(hub, terminal("refused"))).toMatchObject({
    ...accepted,
    value: { attemptClosed: true },
  });
  expect(attemptRow(f)).toEqual({
    patch_digest: null,
    proposal: null,
    terminal: "aborted",
  });
  expect(f.db.query("SELECT * FROM work_order").get()).toEqual(before);
  expect(f.db.query("SELECT 1 FROM control_request").all()).toEqual([]);
  expect(reports(f)).toBe(3);
});

test("a proposal of a stopped or expired attempt is kept but cannot be published", async () => {
  for (const ended of ["stop", "expiry"] as const) {
    using f = recoveryFixture();
    let nowMs = 220;
    using hub = await open(f, { now: () => nowMs });
    const claim = await claimed(hub);
    if (ended === "expiry") nowMs = 900;
    else
      expect(
        await hub.recordWorkControl({
          action: "stop",
          requestId: "stop",
          actor: "operator",
          revision: 1,
          target: claim.workId,
        }),
      ).toEqual(accepted);
    expect(await report(hub, proposal)).toMatchObject(accepted);
    expect(reports(f)).toBe(1);
    expect(await hub.reserveEffect(pushOf(claim))).toMatchObject({
      ok: false,
      code: ended === "stop" ? "stale-evidence" : "lease-lost",
    });
  }
});

test("the next incarnation of a host may make the one push of an issue's recorded result", async () => {
  const workId = "issue:github.com:1:12";
  const successor = { boot: "boot-2", grantRevision: 2 };
  const lost = { ok: false, code: "lease-lost" };
  const pushed = (status: string) =>
    `INSERT INTO effect(p,reservation,invocation,work_id,attempt_no,effect_kind,target_body,digest,expires_ms,consumed_ms,status,evidence)
      VALUES ('work','${"9".repeat(32)}','${"7".repeat(32)}','${workId}',1,'git.push','{"repo":"sample/repository","branch":"other"}','other',890,205,'${status}','{}')`;
  const cases = [
    // [the work, whether its result is recorded, an earlier push, the answer]
    [workId, true, undefined, accepted],
    [workId, true, "definite-refusal", accepted],
    [workId, true, "confirmed-applied", lost],
    [workId, true, "possibly-sent", lost],
    [workId, false, undefined, lost],
    ["work-order", true, undefined, lost],
  ] as const;
  for (const [id, recorded, earlier, answer] of cases) {
    using f = recoveryFixture();
    using hub = await open(f);
    const claim = await claimed(hub, id);
    if (recorded)
      expect(await report(hub, { ...proposal, workId: id })).toMatchObject(
        accepted,
      );
    if (earlier) f.db.run(pushed(earlier));
    await restarted(f, hub, successor);
    const push = { ...pushOf(claim), ...successor };
    expect(await hub.reserveEffect(push)).toMatchObject(answer);
    if (answer === lost) continue;
    // The lease is the successor's now, for this one push and no agent.
    const other = {
      effectKind: "git.push",
      workId: id,
      attempt: 1,
      target: { ...pushTarget, expectedNewHeadSha: "5".repeat(40) },
    } as const;
    f.db.run(
      `UPDATE effect SET status='confirmed-applied',consumed_ms=205,invocation='${"5".repeat(32)}' WHERE reservation='${reservationId}'`,
    );
    f.db.run("UPDATE exclusive_target SET reservation=NULL");
    expect(
      await hub.reserveEffect({
        ...push,
        ...other,
        id: "other",
        idempotencyKey: "other",
        reservationId: "6".repeat(32),
        effectDigest: effectDigest(other),
      }),
    ).toMatchObject({ ok: false, code: "effect-forbidden" });
    expect(await hub.reserveEffect({ ...pushOf(claim), id: "late" })).toEqual(
      expect.objectContaining({ ok: false }),
    );
    const launch = {
      effectKind: "launch",
      workId: id,
      attempt: 1,
      target,
    } as const;
    expect(
      await hub.reserveEffect({
        ...push,
        ...launch,
        id: "launch",
        idempotencyKey: "launch",
        reservationId: "8".repeat(32),
        effectDigest: effectDigest(launch),
      }),
    ).toMatchObject({ ok: false, code: "effect-forbidden" });
  }
});

test("the next incarnation of a host may write what a pull request's recorded result holds", async () => {
  const pull = "pull:github.com:1:41";
  const next = { boot: "boot-2", grantRevision: 2 };
  const lost = { ok: false, code: "lease-lost" };
  const write = { repo: "sample/repository", bindingAuthorityGeneration: 1 };
  const reply = {
    effectKind: "forge.write",
    target: {
      ...write,
      action: "reply-thread",
      prNumber: 41,
      threadId: "PRRT_1",
      threadRevision: 1,
      bodyDigest: patchDigest,
    },
  } as const;
  const comment = {
    effectKind: "tracker.write",
    target: {
      sourceInstanceId: "sample/repository",
      itemId: "12",
      action: "comment",
      bodyDigest: patchDigest,
      bindingAuthorityGeneration: 1,
    },
  } as const;
  const push = { effectKind: "git.push", target: pushTarget } as const;
  // Past the lease, a write is still checked against the offer. This one has
  // no round and settles no merge, so its answers are out of its scope.
  const beyondLease = { ok: false, code: "effect-forbidden" };
  for (const [workId, effect, recorded, unresolved, answer] of [
    [pull, push, true, false, accepted],
    [pull, reply, true, false, beyondLease],
    [pull, comment, true, false, beyondLease],
    [pull, push, false, false, lost],
    [pull, reply, false, false, lost],
    [pull, comment, false, false, lost],
    [pull, reply, true, true, lost],
    [pull, comment, true, true, lost],
    ["issue:github.com:1:12", comment, true, false, lost],
  ] as const) {
    using f = recoveryFixture();
    using hub = await open(f);
    const claim = await claimed(hub, workId);
    if (recorded)
      expect(await report(hub, { ...proposal, workId })).toMatchObject(
        accepted,
      );
    if (unresolved)
      f.db.run(
        `INSERT INTO effect(p,reservation,invocation,work_id,attempt_no,effect_kind,target_body,digest,expires_ms,consumed_ms,status,evidence)
          VALUES ('work','${"9".repeat(32)}','${"7".repeat(32)}','${workId}',1,'forge.write','{}','other',890,205,'possibly-sent','{}')`,
      );
    await restarted(f, hub, next);
    const renewal = await hub.renewLeases({
      hostId: runner.hostId,
      ...next,
      authorityGeneration: 1,
      nowMs: 220,
      leases: [{ leaseId: "lease", workId, attempt: 1 }],
    });
    expect(renewal).toMatchObject({
      value: [{ status: recorded ? "renewed" : "incarnation-fenced" }],
    });
    const asked = { ...effect, workId, attempt: 1 };
    expect(
      await hub.reserveEffect({
        ...pushOf(claim),
        ...next,
        ...asked,
        effectDigest: effectDigest(asked),
      }),
    ).toMatchObject(answer);
  }
});

test("only the host that holds the attempt's lease can report for it", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  await claimed(hub);
  const foreign = { hostId: "2".repeat(32), authorityGeneration: 1 };
  expect(
    await hub.recordWorkResult({
      ...foreign,
      nowMs: 220,
      id: "foreign",
      result: proposal,
    }),
  ).toMatchObject({ ok: false, code: "outside-scope" });
  expect(await report(hub, { ...proposal, leaseId: "other" })).toMatchObject({
    ok: false,
    code: "lease-lost",
  });
  expect(await report(hub, { ...proposal, attempt: 2 })).toMatchObject({
    ok: false,
    code: "not-found",
  });
  expect(reports(f)).toBe(0);
});

test("a comment leaves a started attempt its evidence, a changed fact takes it", async () => {
  for (const changed of [{}, { issueLabels: ["blocked"] }]) {
    using f = recoveryFixture();
    using hub = await open(f);
    const claim = await claimed(hub);
    await readAgain(hub, { sourceRevision: 2, observedAtMs: 212, ...changed });
    expect(await hub.reserveEffect(pushOf(claim))).toMatchObject(
      "issueLabels" in changed
        ? { ok: false, code: "stale-evidence" }
        : accepted,
    );
  }
});

test("a comment that is not read yet keeps a started attempt from acting", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const claim = await claimed(hub);
  await readAgain(hub, { sourceRevision: 2 });
  await readAgain(hub, { sourceRevision: 3 }, false);
  expect(await hub.reserveEffect(pushOf(claim))).toMatchObject({
    ok: false,
    code: "evidence-unread",
  });
});

test("an unread change of the issue keeps a started attempt from acting", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const claim = await claimed(hub);
  await readAgain(hub, { sourceRevision: 2 }, false);
  expect(await hub.reserveEffect(pushOf(claim))).toMatchObject({
    ok: false,
    code: "evidence-unread",
  });
});

test("a comment before the claim still withdraws the offer", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const claim = await offerToRunner(hub, runner);
  await readAgain(hub, { sourceRevision: 2 });
  expect(await hub.claimWork(claim)).toMatchObject({
    ok: false,
    code: "stale-evidence",
  });
});
