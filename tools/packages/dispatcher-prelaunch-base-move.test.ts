// Scope: real-dispatcher (hostAttempts + hostEffects + createPublisher +
// checkConflictOffer + effectLedger + openForge) proof that pre-launch
// BASE_MOVED refusals (beforeSetup, beforeHandOver, lost answer, and host
// restart) spend no try and no idle strike and re-offer on the new base.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { expect, test } from "bun:test";
import { openRoundHost } from "./dispatcher-round-host-fixture.ts";
import { ROUND, readAtHead } from "./hub-rounds-fixture.ts";

async function openDispatcherWorld(options?: {
  readonly dropFirstResult?: boolean;
}) {
  let beforeHandOverHook: (() => void) | undefined;
  // Conflicting PR #7 on branch `topic` against `main`.
  const world = await openRoundHost({
    folder: "jig-prelaunch-base-move-",
    dropFirstResult: options?.dropFirstResult,
    beforeHandOver: () => beforeHandOverHook?.(),
    makeBases(forge) {
      const base1 = forge.commit("main", "base version 1\n", "README.md");
      expect(forge.conflicts("topic", "main")).toBe(true);
      return { base1 };
    },
  });
  const { forge, headSha, bases, on, harness, enrolled, work } = world;
  let cursor: string | null = null;

  async function readConflict(baseSha: string) {
    await on.read(
      {},
      {
        ...readAtHead(headSha),
        mergeable: "CONFLICTING",
        baseRefOid: baseSha,
        baseRef: { target: { oid: baseSha, file: null } },
      },
    );
  }

  async function offerAndFetch() {
    expect(on.due()).toEqual([ROUND]);
    expect(
      await on.hub.hub.offerRound({
        hostId: enrolled.hostId,
        boot: enrolled.incarnation,
        grantRevision: enrolled.grantRevision,
        workId: ROUND,
        offerId: randomBytes(16).toString("hex"),
        lifetimeMs: 60_000,
      }),
    ).toMatchObject({ ok: true });
    const batch = await world.host.hub.feed(cursor, world.host.shutdown.signal);
    cursor = batch.cursor;
    const found = batch.events.findLast(
      (event) => event.kind === "work.offered",
    );
    assert(found?.kind === "work.offered", "expected work.offered");
    return found.payload;
  }

  return {
    on,
    forge,
    headSha,
    ...bases,
    harness,
    get host() {
      return world.host;
    },
    get droppedResults() {
      return world.droppedResults;
    },
    onBeforeHandOver(hook: () => void) {
      beforeHandOverHook = hook;
    },
    restartHost: world.restartHost,
    readConflict,
    offerAndFetch,
    work,
    advanceBase(file: string, content: string) {
      return forge.commit("main", content, file);
    },
    [Symbol.asyncDispose]: () => world[Symbol.asyncDispose](),
  };
}

test("real dispatcher: beforeSetup BASE_MOVED refusal spends no try, pushes nothing, and re-offers on the new base", async () => {
  await using w = await openDispatcherWorld();
  await w.readConflict(w.base1);
  const offer = await w.offerAndFetch();

  // Base moves on the remote before checkConflictOffer runs in beforeSetup.
  const base2 = w.advanceBase("BASE_ONLY.md", "base version 2\n");

  const taken = await w.host.attempts.take(offer);
  assert(
    typeof taken === "object" && "ended" in taken,
    `expected taken attempt, got ${JSON.stringify(taken)}`,
  );
  await taken.ended;

  expect(w.forge.pushes).toBe(0);
  expect(w.forge.head("topic")).toBe(w.headSha);
  expect(await Bun.file(w.harness.launchedFile).exists()).toBe(false);

  // While the Hub still reads base1, it holds back via comparison-refused and
  // has spent 0 tries.
  await w.readConflict(w.base1);
  expect(w.on.due()).toEqual([]);
  expect(w.work()).toMatchObject({
    attempt: { terminal: "failed", releasedBeforeStart: true },
    repair: { decision: { kind: "wait", reason: "comparison-refused" } },
  });
  expect(w.work()?.repair?.newest).toBeUndefined();

  // Once the Hub reads base2, it offers the conflict round again against base2.
  await w.readConflict(base2);
  expect(w.on.due()).toEqual([ROUND]);
  expect(w.work()?.repair).toMatchObject({
    decision: {
      kind: "round",
      round: { task: "conflict.resolve", headSha: w.headSha, baseSha: base2 },
    },
  });
  expect(w.work()?.repair?.newest).toBeUndefined();
}, 30_000);

test("real dispatcher: beforeHandOver BASE_MOVED refusal burns the unused launch admission and spends no try", async () => {
  await using w = await openDispatcherWorld();
  await w.readConflict(w.base1);
  const offer = await w.offerAndFetch();

  // Pass beforeSetup, let the real effectLedger reserve and admit the launch,
  // then move main right before beforeHandOver checks checkConflictOffer.
  let handOverChecks = 0;
  let base2 = "";
  w.onBeforeHandOver(() => {
    handOverChecks += 1;
    base2 = w.advanceBase("HANDOVER_MOVE.md", "moved before handover\n");
  });

  const taken = await w.host.attempts.take(offer);
  assert(
    typeof taken === "object" && "ended" in taken,
    `expected taken attempt, got ${JSON.stringify(taken)}`,
  );
  await taken.ended;

  expect(handOverChecks).toBe(1);
  expect(base2).not.toBe("");
  expect(w.forge.pushes).toBe(0);
  expect(await Bun.file(w.harness.launchedFile).exists()).toBe(false);

  // Launch admission was burned as confirmed-absent (unusedAdmission: true),
  // so the Hub counts 0 tries and re-offers against base2.
  await w.readConflict(base2);
  expect(w.on.due()).toEqual([ROUND]);
  expect(w.work()).toMatchObject({
    attempt: { terminal: "failed", releasedBeforeStart: true },
    repair: {
      decision: {
        kind: "round",
        round: { task: "conflict.resolve", headSha: w.headSha, baseSha: base2 },
      },
    },
  });
  expect(w.work()?.repair?.newest).toBeUndefined();
}, 30_000);

test("real dispatcher: lost work.result answer and host restart in between spend no try and re-offer on the new base", async () => {
  // 1. Lost HTTP answer on work.result: real publisher retries under the same
  // idempotencyKey and replays cleanly with 0 tries spent.
  await using w = await openDispatcherWorld({ dropFirstResult: true });
  await w.readConflict(w.base1);
  const offer1 = await w.offerAndFetch();
  const base2 = w.advanceBase("LOST_ANSWER.md", "base 2\n");

  const taken1 = await w.host.attempts.take(offer1);
  assert(
    typeof taken1 === "object" && "ended" in taken1,
    `expected taken attempt, got ${JSON.stringify(taken1)}`,
  );
  await taken1.ended;

  expect(w.droppedResults).toBe(1);
  await w.readConflict(base2);
  expect(w.on.due()).toEqual([ROUND]);
  expect(w.work()?.attempt?.releasedBeforeStart).toBe(true);
  expect(w.work()?.repair?.newest).toBeUndefined();

  // 2. Host crash & restart between claim/refusal and lease release:
  // Hub receives the refusal, host dies with slot in `granted`, restarted host
  // recovers by releasing with refused-before-launch, Hub still spends 0 tries
  // and offers against base3.
  const offer2 = await w.offerAndFetch();
  const base3 = w.advanceBase("HOST_RESTART.md", "base 3\n");
  const slot = w.host.slots.open();
  const claimKey = `claim:${randomBytes(16).toString("hex")}`;
  const grant = await w.host.attempts.askClaim(slot, offer2, {
    idempotencyKey: claimKey,
    offerId: offer2.offerId,
    workId: offer2.workId,
    expectedEvidenceRevision: offer2.evidenceRevision,
    evaluationGeneration: offer2.evaluationGeneration,
    grantRevision: offer2.grantRevision,
  });
  assert(typeof grant === "object", `claim failed: ${String(grant)}`);

  // Run the real conflictRefusal check (sends work.result with BASE_MOVED),
  // then simulate an immediate host crash before lease.release.
  const refuse = await w.host.effects.conflictRefusal?.(
    offer2,
    grant,
    w.host.shutdown.signal,
    false,
  );
  assert(refuse, "expected pre-launch BASE_MOVED refusal");
  await refuse();

  const restarted = w.restartHost(false);
  const heldSlots = restarted.slots.held();
  expect(heldSlots).toHaveLength(1);
  const [recoveredSlot] = heldSlots;
  assert(recoveredSlot);
  const held = recoveredSlot.read();
  assert(held?.phase === "granted");
  await restarted.attempts.release(
    recoveredSlot,
    held.offer,
    held.grant,
    "refused-before-launch",
    false,
  );
  expect(restarted.slots.held()).toEqual([]);

  await w.readConflict(base3);
  expect(w.on.due()).toEqual([ROUND]);
  expect(w.work()).toMatchObject({
    attempt: { terminal: "failed", releasedBeforeStart: true },
    repair: {
      decision: {
        kind: "round",
        round: { task: "conflict.resolve", headSha: w.headSha, baseSha: base3 },
      },
    },
  });
  expect(w.work()?.repair?.newest).toBeUndefined();
}, 30_000);
