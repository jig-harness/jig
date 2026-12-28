// Scope: one whole recovery of the installed Hub, joined from end to end. It is
// killed, loses its database, and comes back from a backup that misses four
// decisions and what one host did meanwhile, while an old coordinator still
// holds the fence from before. The suites beside this one cover each rule with
// all its cases; this one proves that they hold together, on the wire.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import {
  HOLD_MS,
  type Installation,
  recordFacts,
  REPO,
  withInstallation,
} from "./installation.ts";
import { ALICE } from "../hub-viewer-requests.ts";
import { STORES } from "./recovery-store.ts";
import {
  claimOf,
  effectsOf,
  granted,
  offered,
  offerIn,
  proposal,
  report,
  reserveOf,
} from "./work.ts";

const work = (number: number) => `issue:github.com:1001:${number}`;
const UNCERTAIN = work(12);
const RETRIED = work(13);
const STOPPED = work(14);
const OFFERED = work(15);
/** The replies these scenarios look for. */
const refusal = (status: number, code: string) => ({
  status,
  payload: { code },
});
const quarantined = refusal(503, "quarantine-active");
const paused = refusal(503, "recovery-paused");
const staleEpoch = refusal(409, "stale-recovery-epoch");
const outside = refusal(403, "outside-scope");
const gone = refusal(409, "offer-expired");
const recorded = { status: 200, payload: { state: "recorded" } };
const unknown = { state: "uncertain", reported: false };

const dispatch = (hub: Installation, workId: string, code?: number) =>
  hub
    .programs()
    .administer(["dispatch", `${REPO}#${workId.split(":").at(-1)}`], code);

/** Everything the backup misses, once, as the database keeps it. */
const missed = (hub: Installation) => ({
  grants: hub.rows("SELECT * FROM access_revision ORDER BY p,subject"),
  requests: hub.rows("SELECT * FROM control_request ORDER BY action"),
  work: hub.rows("SELECT * FROM work_order ORDER BY work_id"),
  effects: hub.rows("SELECT * FROM effect"),
});

/** One viewer's request about work, as its own token asks for it. */
function ask(
  hub: Installation,
  token: string,
  verb: "retry" | "stop",
  workId: string,
  key: string = verb,
) {
  const [row] = hub.rows(
    `SELECT evidence_rev AS rev, (SELECT max(attempt_no) FROM attempt
       WHERE work_id='${workId}') AS attempt
     FROM work_order WHERE work_id='${workId}'`,
  );
  return hub.viewer.ask(token, `/feed/requests/${verb}`, `work.${verb}`, {
    workId,
    idempotencyKey: key,
    ...(verb === "stop"
      ? { scope: "drive", reason: "A person stopped it" }
      : {
          attempt: Number(row?.attempt),
          expectedEvidenceRevision: Number(row?.rev),
        }),
  });
}

/** An enrolled host with two claims and two open offers, and the viewer. */
async function prepare(hub: Installation) {
  hub.apis.open([12, 13, 14, 15].map((number) => ({ number })));
  await hub.programs().join();
  await hub.viewer.allow(["work.read", "work.operate"]);
  const { token } = await hub
    .programs()
    .administer(["token", ALICE, "--class", "human-cli"]);
  for (const workId of [UNCERTAIN, RETRIED, STOPPED, OFFERED])
    await dispatch(hub, workId);
  const { events } = await offered(hub, null);
  const offerOf = (workId: string) =>
    events.find((event) => offerIn(event).workId === workId);
  const lease = await granted(hub, offerOf(UNCERTAIN));
  await report(hub, lease, proposal);
  const failed = await granted(hub, offerOf(RETRIED));
  await report(hub, failed, { resultKind: "terminal", outcome: "failed" });
  return {
    token: String(token),
    lease,
    openOffer: offerOf(OFFERED),
    stoppedOffer: offerOf(STOPPED),
  };
}
type Prepared = Awaited<ReturnType<typeof prepare>>;

/** The four decisions that no backup holds, and where each reader stands. */
async function decideMore(hub: Installation, { token, lease }: Prepared) {
  expect(await ask(hub, token, "retry", RETRIED)).toMatchObject(recorded);
  expect(await ask(hub, token, "stop", STOPPED)).toMatchObject(recorded);
  using effects = effectsOf(hub, { cut: true });
  expect(await effects.push(lease)).toMatchObject(unknown);
  expect(effects.sent()).toEqual(["push"]);
  await hub.viewer.allow(["work.read"]);
  expect(await ask(hub, token, "stop", OFFERED, "lost")).toMatchObject(outside);
  const snapshot = await hub.viewer.ask(
    token,
    "/feed/snapshot",
    "viewer.snapshot",
    { views: ["work"] },
  );
  expect(snapshot.status).toBe(200);
  return {
    viewerCursor: snapshot.payload.cursor,
    hostCursor: (await offered(hub, null)).cursor,
    kept: missed(hub),
    consumed: effects.consumed(lease),
  };
}
type Decided = Prepared & Awaited<ReturnType<typeof decideMore>>;

/** Restore the backup beside a coordinator that still holds the old fence, and
 * show that this one can append, commit and sign nothing afterwards. */
async function restoreBesideOld(
  hub: Installation,
  { backup, openOffer }: Decided & { readonly backup: string },
) {
  const { config, store, host, cwd } = hub;
  const old = join(cwd, "old.sqlite");
  for (const suffix of ["", "-wal", "-run"])
    copyFileSync(config.databasePath + suffix, old + suffix);
  hub.loseDatabase();
  let restored: Record<string, unknown> = {};
  await hub.serveCopy(old, async (hostUrl) => {
    expect(await hub.epoch(hostUrl)).toMatchObject({
      signed: true,
      recoveryEpoch: 0,
      quarantineActive: false,
    });
    const held = await store.position();
    hub.command("start", "unprovisioned-database");
    copyFileSync(backup, config.databasePath);
    hub.command("start", "restore-required");
    expect(await store.position()).toEqual(held);
    restored = await hub.restore();

    const { fence, epoch } = held;
    const state = async () => ({
      heads: await store.heads(),
      attempts: hub.rows("SELECT * FROM attempt", old),
      decisions: hub.rows("SELECT * FROM partition_head ORDER BY p", old),
    });
    const before = await state();
    expect(await store.position()).toEqual({
      fence: fence + 1,
      epoch: epoch + 1,
      generations: [2],
    });
    expect(
      await claimOf(hub, openOffer, {
        hubUrl: new URL(hostUrl).origin,
        enrollment: host.current(),
      }),
    ).toMatchObject(paused);
    const asked = await hub.epoch(hostUrl);
    expect(asked).toMatchObject({ signed: false, code: "recovery-paused" });
    const oldFence = {
      instanceId: config.instanceId,
      coordinatorFenceToken: fence,
      recoveryEpoch: epoch,
    };
    expect(
      await store.port.log.withCurrentFence(oldFence, () => "signed"),
    ).toEqual({ ok: false, code: "stale-fence" });
    expect(await state()).toEqual(before);
  });
  return restored;
}

/** The three requests that could start something, signed as the host knows. */
async function admissions(hub: Installation, { lease, ...was }: Decided) {
  return [
    await claimOf(hub, was.openOffer),
    await reserveOf(hub, lease),
    await hub.host.ask("/v1/effect/consume", "effect.consume", was.consumed),
  ];
}

const closed = (hub: Installation, was: Decided) => async () => {
  const before = hub.rows("SELECT * FROM attempt");
  for (const reply of await admissions(hub, was))
    expect(reply).toMatchObject(quarantined);
  expect(hub.rows("SELECT * FROM attempt")).toEqual(before);
};

/** What the host and the viewer brought from before the restore is refused or
 * starts them over, and the host then learns the new epoch. */
async function readersStartOver(hub: Installation, was: Decided) {
  for (const reply of await admissions(hub, was))
    expect(reply).toMatchObject(staleEpoch);
  expect(await hub.programs().host("status")).toMatchObject({
    grantRevision: 1,
  });
  expect(hub.host.current()).toMatchObject({
    recoveryEpoch: 1,
    authorityGeneration: 2,
  });
  expect(await offered(hub, was.hostCursor)).toMatchObject({
    reset: true,
    resetReason: "restore-resync",
    events: [],
  });
  expect(
    await hub.viewer.ask(was.token, "/feed/changes", "viewer.changes", {
      cursor: was.viewerCursor,
    }),
  ).toMatchObject({
    status: 200,
    payload: {
      cursor: null,
      reset: true,
      scopeInvalidation: { reason: "cursor-expired" },
    },
  });
}

/** Nothing is admitted until the deadline, nor after it until the uncertain
 * effect is escalated. Then the same process admits work again. */
async function reopens(hub: Installation, was: Decided, deadline: number) {
  const { clock } = hub;
  const expectClosed = closed(hub, was);
  for (const [now, quarantineEndsAtMs] of [
    [clock.now(), deadline],
    [deadline - 1, deadline],
    [deadline, null],
    [deadline + 60_000, null],
  ] as const) {
    clock.freeze(now);
    expect(await hub.epoch()).toMatchObject({
      recoveryEpoch: 1,
      quarantineActive: true,
      quarantineEndsAtMs,
    });
    await expectClosed();
  }
  using effects = effectsOf(hub);
  expect(await effects.recover()).toMatchObject([
    { outcome: { state: "uncertain", reported: true } },
  ]);
  expect(await hub.epoch()).toMatchObject({
    quarantineActive: false,
    quarantineEndsAtMs: null,
  });
}

/** Each of the four decisions has its effect, and has it once. */
async function decisionsHold(hub: Installation, was: Decided) {
  const { token, lease, openOffer, stoppedOffer, consumed } = was;
  expect(await ask(hub, token, "stop", OFFERED, "lost")).toMatchObject(outside);
  for (const offer of [openOffer, stoppedOffer])
    expect(await claimOf(hub, offer)).toMatchObject(gone);
  expect(await dispatch(hub, STOPPED, 1)).toStartWith("work-held:");
  expect(await dispatch(hub, UNCERTAIN, 1)).toStartWith("already-claimed:");
  using effects = effectsOf(hub);
  expect(await effects.push(lease)).toMatchObject({ state: "uncertain" });
  for (const [reply, code] of [
    [
      await hub.host.ask("/v1/effect/consume", "effect.consume", consumed),
      "already-consumed",
    ],
    [await reserveOf(hub, lease), "lease-lost"],
  ] as const)
    expect(reply).toMatchObject({
      status: 409,
      kind: "effect.refused",
      payload: { code },
    });
  expect(effects.sent()).toEqual(["push"]);
}

const effectStates = (hub: Installation) =>
  hub.rows("SELECT work_id,status FROM effect");

for (const { kind, skipped } of STORES)
  test.skipIf(skipped)(
    `a killed Hub that lost its database recovers once from a backup and a ${kind} log`,
    async () => {
      await withInstallation(kind, async (hub) => {
        const { clock, startedAtMs, cwd, store } = hub;
        const backup = join(cwd, "backup.sqlite");
        let was: Decided | undefined;
        hub.command("provision");
        await hub.serve(async () => {
          clock.freeze(startedAtMs + HOLD_MS);
          const prepared = await prepare(hub);
          hub.command("backup", undefined, [backup]);
          was = { ...prepared, ...(await decideMore(hub, prepared)) };
        }, true);
        assert(was);
        const { kept } = was;

        const restoredAtMs = clock.now();
        const restored = await restoreBesideOld(hub, { ...was, backup });
        const deadline = Number(restored.quarantineEndsAtMs);
        expect(restored).toMatchObject({
          recoveryEpoch: 1,
          authorityGeneration: 2,
          refusedSources: [],
        });
        expect(deadline).toBeGreaterThanOrEqual(restoredAtMs + 6 * 60_000);
        expect(hub.rows("SELECT generation FROM instance_root")).toEqual([
          { generation: 2 },
        ]);
        expect(hub.rows("SELECT epoch FROM recovery_position")).toEqual([
          { epoch: 1 },
        ]);
        expect(missed(hub)).toEqual(kept);

        await hub.serve(async () => {
          await readersStartOver(hub, was as Decided);
          await reopens(hub, was as Decided, deadline);
          await decisionsHold(hub, was as Decided);
          expect(await dispatch(hub, RETRIED)).toMatchObject({
            workId: RETRIED,
          });
        });

        // One more restart brings nothing back a second time.
        const settled = missed(hub);
        expect(settled.grants).toEqual(kept.grants);
        expect(settled.requests).toEqual(kept.requests);
        expect(effectStates(hub)).toEqual([
          { work_id: UNCERTAIN, status: "escalated" },
        ]);
        await hub.serve(async () => {
          expect(await hub.epoch()).toMatchObject({
            recoveryEpoch: 1,
            quarantineActive: false,
          });
          expect(missed(hub)).toEqual(settled);
          await decisionsHold(hub, was as Decided);
          const { events } = await offered(hub, null);
          expect(events).toHaveLength(1);
          expect(await claimOf(hub, events[0])).toMatchObject({
            status: 200,
            payload: { workId: RETRIED, attempt: 2, authorityGeneration: 2 },
          });
          expect(await dispatch(hub, RETRIED, 1)).toStartWith(
            "already-claimed:",
          );
        });
        expect(await store.position()).toMatchObject({
          epoch: 1,
          generations: [2],
        });
        recordFacts({
          log: kind,
          recoveryEpoch: 1,
          authorityGeneration: 2,
          quarantineMs: deadline - restoredAtMs,
        });
      });
    },
    120_000,
  );
