// Scope: how a trusted read re-establishes an approval decision: its bounded
// expiry, the check at emission, and the dispute a connector history left.
import { strict as assert } from "node:assert";
import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  type RecoveredHubStorage,
  recoverHubStorage,
  type SourceObservation,
} from "../../packages/hub/src/storage/index.ts";
import { submit } from "./hub-connector-fixture.ts";
import { accepted, databaseAt } from "./hub-storage-fixture.ts";
import {
  approvedBy,
  issue,
  issueHint,
  issueRead,
  item,
  pull,
  pullFacts,
  pullHint,
  pullRead,
  readCommit,
  sha,
} from "./hub-storage-read-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const stale = { ok: false, code: "stale-evidence" } as const;
const REQUIREMENTS = `sha256:${"e".repeat(64)}`;

const report = (
  store: RecoveredHubStorage,
  ...observations: SourceObservation[]
) => submit(store, observations);

async function reported(
  store: RecoveredHubStorage,
  observation: SourceObservation,
) {
  expect(await report(store, observation)).toMatchObject({
    ok: true,
    payload: { acceptedCount: 1 },
  });
}

/** Capture and commit at once: a read nothing interrupted. */
async function readNow(
  store: RecoveredHubStorage,
  target: typeof pull,
  reads: Parameters<typeof readCommit>[1],
  rest?: Parameters<typeof readCommit>[2],
) {
  expect(
    await store.recordTrustedRead(
      readCommit(store.captureSourceTarget(target), reads, rest),
    ),
  ).toEqual(accepted);
}

const approvalHint = (reviews: readonly string[], sourceRevision: number) =>
  pullHint({ approvalEvidence: approvedBy(reviews) }, sourceRevision);

/** The decision an emitter would rest on at `nowMs`. */
const emitted = (
  store: Pick<RecoveredHubStorage, "liveApproval">,
  nowMs: number,
  bound: Partial<Parameters<RecoveredHubStorage["liveApproval"]>[0]> = {},
) =>
  store.liveApproval({
    partition: pull.partition,
    item: pull.target,
    headSha: pullFacts.headSha,
    baseSha: pullFacts.baseSha,
    baseRef: "main",
    requirementsDigest: null,
    nowMs,
    ...bound,
  });

/** The states a subject's dispute went through, oldest first. */
const disputes = ({ db }: { readonly db: Database }) =>
  db
    .query<{ entity: string; status: string }, []>(
      `SELECT entity,json_extract(body,'$.status') AS status FROM event_record
        WHERE family='connector-dispute' ORDER BY entity,revision`,
    )
    .values();

const HISTORY = JSON.stringify(["forge", pull.target]);
const MERGE = JSON.stringify(["forge", pull.target, "merge"]);

test("the approval receipt keeps the comparison and a digest of its reviews", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  await readNow(store, pull, [
    pullRead({ approvalEvidence: approvedBy(["one"]) }),
  ]);
  const receipt = f.db
    .query<{ body: string }, []>(
      "SELECT body FROM event_record WHERE family='approval'",
    )
    .get();
  assert(receipt);
  expect(JSON.parse(receipt.body)).toEqual({
    version: 1,
    decision: "approved",
    coverage: "complete",
    baseRef: "main",
    baseSha: pullFacts.baseSha,
    headSha: pullFacts.headSha,
    reviewDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
  });
  expect(emitted(store, 2_000)).toMatchObject({
    ok: true,
    value: { decision: "approved" },
  });
});

test("a trusted read that omits the approval ends the earlier one", async () => {
  for (const coverage of ["partial", "complete"] as const) {
    using f = recoveryFixture();
    using store = await open(f);
    await readNow(store, pull, [
      pullRead({ approvalEvidence: approvedBy(["one"]) }),
    ]);
    expect(emitted(store, 2_000)).toMatchObject({
      ok: true,
      value: { decision: "approved" },
    });
    await readNow(store, pull, [pullRead({ observedAtMs: 1_500 })], {
      coverage,
    });
    expect(item(store, pull).approval).toMatchObject({
      decision: "approved",
      observedAtMs: 1_000,
      expiresAtMs: null,
    });
    expect(emitted(store, 2_000)).toEqual(stale);
  }
});

test("an approval lives ten minutes, or until the first thing it rests on expires", async () => {
  for (const [evidenceExpiresAtMs, expiresAtMs] of [
    [undefined, 601_000],
    [900_000, 601_000],
    [31_000, 31_000],
    [1_000, null],
  ] as const) {
    using f = recoveryFixture();
    using store = await open(f);
    await readNow(
      store,
      pull,
      [pullRead({ approvalEvidence: approvedBy(["one"]) })],
      evidenceExpiresAtMs === undefined ? {} : { evidenceExpiresAtMs },
    );
    expect(item(store, pull).approval?.expiresAtMs).toBe(expiresAtMs);
    if (expiresAtMs === null) continue;
    expect(emitted(store, expiresAtMs - 1).ok).toBe(true);
    expect(emitted(store, expiresAtMs)).toEqual(stale);
  }
});

test("an approval is evidence for its own head, base and requirements only", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  expect(emitted(store, 1_000)).toEqual(stale);
  await readNow(store, pull, [
    pullRead({
      approvalEvidence: {
        ...approvedBy(["one"]),
        requirementsDigest: REQUIREMENTS,
      },
    }),
  ]);
  const bound = { requirementsDigest: REQUIREMENTS };
  expect(emitted(store, 2_000, bound)).toEqual({
    ok: true,
    value: {
      decision: "approved",
      headSha: pullFacts.headSha,
      baseSha: pullFacts.baseSha,
      baseRef: "main",
      requirementsDigest: REQUIREMENTS,
      coverage: "complete",
      sourceRevision: 900,
      observedAtMs: 1_000,
      expiresAtMs: 601_000,
    },
  });
  for (const other of [
    { headSha: sha("c") },
    { baseSha: sha("c") },
    { baseRef: "release" },
    { requirementsDigest: null },
    { requirementsDigest: `sha256:${"f".repeat(64)}` },
    { item: '["pull",8]' },
  ])
    expect(emitted(store, 2_000, { ...bound, ...other })).toEqual(stale);
});

test("a disputed approval is unknown until a trusted read settles it, once", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  await reported(store, approvalHint(["one", "two"], 1));
  await reported(store, approvalHint(["one"], 2));
  expect(disputes(f)).toEqual([[HISTORY, "open"]]);
  expect(item(store, pull)).toMatchObject({
    historyCoverage: "unknown",
    approval: { coverage: "unknown", expiresAtMs: null },
  });
  // Neither the missing review again nor any other claim settles it.
  await reported(store, approvalHint(["one", "two"], 3));
  await reported(store, approvalHint(["one", "two", "three"], 4));
  expect(disputes(f)).toEqual([[HISTORY, "open"]]);
  expect(item(store, pull)).toMatchObject({
    historyCoverage: "unknown",
    approval: { coverage: "unknown", expiresAtMs: null },
  });
  expect(emitted(store, 2_000)).toEqual(stale);

  const before = store.captureSourceTarget(pull).watermark;
  const { evidenceRevision } = item(store, pull);
  await readNow(store, pull, [
    pullRead({ approvalEvidence: approvedBy(["one", "three"]) }),
  ]);
  expect(store.captureSourceTarget(pull).watermark).toBe(before + 1);
  expect(item(store, pull)).toMatchObject({
    evidenceRevision: evidenceRevision + 1,
    historyCoverage: "complete",
    approval: {
      decision: "approved",
      coverage: "complete",
      expiresAtMs: 601_000,
    },
  });
  expect(disputes(f)).toEqual([
    [HISTORY, "open"],
    [HISTORY, "settled"],
  ]);
  expect(
    f.db
      .query(
        `SELECT occurred_ms,json_extract(body,'$.settledBy') AS settled_by,
            json_extract(body,'$.evidenceRevision') AS evidence
          FROM event_record WHERE family='connector-dispute' ORDER BY revision DESC LIMIT 1`,
      )
      .values(),
  ).toEqual([[1_000, "trusted-read", evidenceRevision + 1]]);
  expect(emitted(store, 2_000).ok).toBe(true);
});

test("a settled history is disputed again only over what the source confirmed", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  await reported(store, approvalHint(["one", "two"], 1));
  await reported(store, approvalHint(["one"], 2));
  await readNow(store, pull, [
    pullRead({ approvalEvidence: approvedBy(["one"]) }),
  ]);
  const settled = [
    [HISTORY, "open"],
    [HISTORY, "settled"],
  ];
  // The source never had the second review, so leaving it out is right.
  await reported(store, approvalHint(["one"], 3));
  expect(disputes(f)).toEqual(settled);
  await reported(store, approvalHint([], 4));
  expect(disputes(f)).toEqual([...settled, [HISTORY, "open"]]);
  expect(item(store, pull)).toMatchObject({
    historyCoverage: "unknown",
    approval: { decision: "approved", coverage: "unknown", expiresAtMs: null },
  });
  expect(emitted(store, 2_000)).toEqual(stale);
  expect(store.pendingSourceRefreshes(pull.partition, 5, 2_000)).toMatchObject([
    { target: pull.target },
  ]);
  // Once the source states the second review, leaving it out is a dispute.
  await readNow(store, pull, [
    pullRead({ approvalEvidence: approvedBy(["one", "two"]) }),
  ]);
  await reported(store, approvalHint(["one"], 5));
  expect(disputes(f)).toEqual([
    ...settled,
    [HISTORY, "open"],
    [HISTORY, "settled"],
    [HISTORY, "open"],
  ]);
});

test("a read that cannot vouch for the whole history settles nothing", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  await reported(store, approvalHint(["one", "two"], 1));
  await reported(store, approvalHint(["one"], 2));
  const unsettled = [[HISTORY, "open"]];
  for (const approvalEvidence of [
    undefined,
    { ...approvedBy(["one"]), coverage: "complete" } as const,
    { ...approvedBy(["one"]), coverage: "partial" } as const,
    { ...approvedBy(["one"]), coverage: "unknown" } as const,
  ]) {
    await readNow(
      store,
      pull,
      [pullRead(approvalEvidence ? { approvalEvidence } : {})],
      { coverage: "partial" },
    );
    expect(disputes(f)).toEqual(unsettled);
    expect(item(store, pull).historyCoverage).not.toBe("complete");
    expect(emitted(store, 2_000)).toEqual(stale);
  }
  // A trusted read that itself drops a confirmed review settles nothing.
  await readNow(store, pull, [pullRead({ approvalEvidence: approvedBy([]) })]);
  expect(disputes(f)).toEqual(unsettled);
  expect(emitted(store, 2_000)).toEqual(stale);
  await readNow(store, pull, [
    pullRead({ approvalEvidence: approvedBy(["one"]) }),
  ]);
  expect(disputes(f)).toEqual([...unsettled, [HISTORY, "settled"]]);
  expect(emitted(store, 2_000).ok).toBe(true);
});

test("a whole read of a pull whose history is partial leaves a dispute open", async () => {
  const partial = (reviews: readonly string[]) =>
    pullRead({
      approvalEvidence: { ...approvedBy(reviews), coverage: "partial" },
    });
  const undecided = (store: RecoveredHubStorage) => {
    expect(item(store, pull)).toMatchObject({
      historyCoverage: "unknown",
      approval: { coverage: "unknown", expiresAtMs: null },
    });
    expect(emitted(store, 2_000)).toEqual(stale);
  };
  {
    using f = recoveryFixture();
    using store = await open(f);
    await reported(store, approvalHint(["one", "two"], 1));
    await reported(store, approvalHint(["one"], 2));
    await readNow(store, pull, [partial(["one"])]);
    expect(disputes(f)).toEqual([[HISTORY, "open"]]);
    undecided(store);
  }
  // So does one between two reads of the source itself.
  using f = recoveryFixture();
  using store = await open(f);
  const whole = (reviews: readonly string[]) =>
    readNow(store, pull, [pullRead({ approvalEvidence: approvedBy(reviews) })]);
  await whole(["one", "two"]);
  expect(emitted(store, 2_000).ok).toBe(true);
  await whole(["one"]);
  undecided(store);
  await readNow(store, pull, [partial(["one"])]);
  undecided(store);
  await whole(["one", "two"]);
  expect(disputes(f)).toEqual([
    [HISTORY, "open"],
    [HISTORY, "settled"],
  ]);
  expect(emitted(store, 2_000).ok).toBe(true);
});

test("two merges of one pull stay disputed until the source names one", async () => {
  const landed = (eventId: string, revision = 1) =>
    ({
      eventId,
      revision,
      occurredAtMs: 900,
      beforeSha: pullFacts.baseSha,
      afterSha: pullFacts.headSha,
    }) as const;
  using f = recoveryFixture();
  using store = await open(f);
  const merged = (eventId: string, sourceRevision: number) =>
    pullHint({ state: "merged", landed: landed(eventId) }, sourceRevision);
  await reported(store, merged("first", 1));
  await reported(store, merged("second", 2));
  expect(disputes(f)).toEqual([[MERGE, "open"]]);
  await readNow(store, pull, [
    pullRead({ state: "merged", approvalEvidence: approvedBy([]) }),
  ]);
  expect(disputes(f)).toEqual([[MERGE, "open"]]);
  await readNow(store, pull, [
    pullRead({ state: "merged", landed: landed("second") }),
  ]);
  const settled = [
    [MERGE, "open"],
    [MERGE, "settled"],
  ];
  expect(disputes(f)).toEqual(settled);
  await reported(store, merged("second", 3));
  expect(disputes(f)).toEqual(settled);
  await reported(store, merged("first", 4));
  expect(disputes(f)).toEqual([...settled, [MERGE, "open"]]);
  // A read of an unmerged pull bears neither out. Claimed again, they disagree.
  await readNow(store, pull, [pullRead({ state: "open" })]);
  const unmerged = [...settled, ...settled];
  expect(disputes(f)).toEqual(unmerged);
  await reported(store, merged("first", 5));
  expect(disputes(f)).toEqual(unmerged);
  await reported(store, merged("second", 6));
  expect(disputes(f)).toEqual([...unmerged, [MERGE, "open"]]);
});

test("a merge dispute keeps a trusted read's approval unknown until settled", async () => {
  const landed = (eventId: string) => ({
    eventId,
    revision: 1,
    occurredAtMs: 900,
    beforeSha: pullFacts.baseSha,
    afterSha: pullFacts.headSha,
  });
  using f = recoveryFixture();
  using store = await open(f);
  const merged = (eventId: string, sourceRevision: number) =>
    pullHint({ state: "merged", landed: landed(eventId) }, sourceRevision);
  await reported(store, merged("first", 1));
  await reported(store, merged("second", 2));
  expect(disputes(f)).toEqual([[MERGE, "open"]]);
  // A complete read that leaves the merge unstated settles nothing.
  await readNow(store, pull, [
    pullRead({ state: "merged", approvalEvidence: approvedBy(["one"]) }),
  ]);
  expect(disputes(f)).toEqual([[MERGE, "open"]]);
  expect(item(store, pull)).toMatchObject({
    historyCoverage: "unknown",
    approval: { coverage: "unknown", expiresAtMs: null },
  });
  expect(emitted(store, 2_000)).toEqual(stale);
  await readNow(store, pull, [
    pullRead({
      state: "merged",
      landed: landed("second"),
      approvalEvidence: approvedBy(["one"]),
    }),
  ]);
  expect(disputes(f)).toEqual([
    [MERGE, "open"],
    [MERGE, "settled"],
  ]);
  expect(item(store, pull)).toMatchObject({
    historyCoverage: "complete",
    approval: { decision: "approved", coverage: "complete" },
  });
  expect(emitted(store, 2_000).ok).toBe(true);
});

test("a complete report cannot omit an event only a trusted read confirmed", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  await readNow(store, pull, [
    pullRead({ approvalEvidence: approvedBy(["one", "two"]) }),
  ]);
  await reported(store, approvalHint(["one"], 2));
  expect(disputes(f)).toEqual([[HISTORY, "open"]]);
  // Sending the omitted event again does not settle the dispute.
  await reported(store, approvalHint(["one", "two"], 3));
  expect(disputes(f)).toEqual([[HISTORY, "open"]]);
  // A whole read that leaves the confirmed event out still confirms nothing.
  await readNow(store, pull, [
    pullRead({ approvalEvidence: approvedBy(["one"]) }),
  ]);
  expect(item(store, pull)).toMatchObject({
    historyCoverage: "unknown",
    approval: { coverage: "unknown", expiresAtMs: null },
  });
  expect(emitted(store, 2_000)).toEqual(stale);
  await readNow(store, pull, [
    pullRead({ approvalEvidence: approvedBy(["one", "two"]) }),
  ]);
  expect(disputes(f)).toEqual([
    [HISTORY, "open"],
    [HISTORY, "settled"],
  ]);
  expect(item(store, pull)).toMatchObject({
    historyCoverage: "complete",
    approval: { decision: "approved", coverage: "complete" },
  });
  expect(emitted(store, 2_000).ok).toBe(true);
});

test("a report that regresses a read's confirmed event revision is disputed", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  const revised = (revision: number) => ({
    ...approvedBy(["one"]),
    events: approvedBy(["one"]).events.map((event) => ({
      ...event,
      revision,
    })),
  });
  await readNow(store, pull, [pullRead({ approvalEvidence: revised(2) })]);
  await reported(store, approvalHint(["one"], 2));
  expect(disputes(f)).toEqual([[HISTORY, "open"]]);
});

test("connector claims must match the contents of confirmed reviews", async () => {
  for (const [revision, actorId, disputed] of [
    [1, "user-one", true],
    [2, "user-other", true],
    [2, "user-one", false],
  ] as const) {
    using f = recoveryFixture();
    using store = await open(f);
    const evidence = approvedBy(["one"]);
    await readNow(store, pull, [pullRead({ approvalEvidence: evidence })]);
    await reported(
      store,
      pullHint(
        {
          approvalEvidence: {
            ...evidence,
            events: evidence.events.map((event) => ({
              ...event,
              revision,
              actorId,
              reviewerId: actorId,
              occurredAtMs: 950,
            })),
          },
        },
        2,
      ),
    );
    expect(disputes(f)).toEqual(disputed ? [[HISTORY, "open"]] : []);
    expect(emitted(store, 2_000).ok).toBe(!disputed);
  }
});

test("a stale connector member cannot dispute a history in a changing batch", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  await reported(store, approvalHint(["one", "two"], 3));
  await readNow(store, pull, [
    pullRead({ approvalEvidence: approvedBy(["one", "two"]) }),
  ]);
  const before = store.captureSourceTarget(pull);
  expect(
    await report(store, approvalHint(["one"], 2), pullHint({ prNumber: 8 }, 1)),
  ).toMatchObject({ ok: true, payload: { acceptedCount: 1 } });
  expect(disputes(f)).toEqual([]);
  expect(store.captureSourceTarget(pull)).toEqual(before);
  expect(emitted(store, 2_000).ok).toBe(true);
});

test("a stale connector report still retains independent event revisions", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  const recent = { ...approvedBy(["one"]), coverage: "partial" as const };
  await reported(store, pullHint({ approvalEvidence: recent }, 3));
  await readNow(store, pull, [
    pullRead({ approvalEvidence: approvedBy(["one"]) }),
  ]);
  const before = store.captureSourceTarget(pull);
  const retained = f.db.query(`SELECT revision FROM event_record
    WHERE family='connector-approval' AND entity='[7,"event-two"]'`);
  expect(retained.values()).toEqual([]);
  expect(await report(store, approvalHint(["one", "two"], 2))).toMatchObject({
    ok: true,
    payload: { acceptedCount: 0 },
  });
  expect(retained.values()).toEqual([[1]]);
  expect(disputes(f)).toEqual([]);
  expect(store.captureSourceTarget(pull)).toEqual(before);
  expect(emitted(store, 2_000).ok).toBe(true);
});

test("a complete issue report cannot omit an event only a trusted read confirmed", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  const workflow = {
    eventKind: "workflow" as const,
    eventId: "started",
    revision: 1,
    occurredAtMs: 800,
    state: "Todo" as const,
  };
  const scope = (eventId: string) => ({
    eventKind: "scope" as const,
    eventId,
    revision: 1,
    occurredAtMs: 900,
    criteriaDigest: REQUIREMENTS,
    requiredPulls: [],
  });
  const history = (
    events: readonly (typeof workflow | ReturnType<typeof scope>)[],
  ) => ({ coverage: "complete" as const, events: [...events] });
  await readNow(store, issue, [
    issueRead({
      deliveryHistory: history([workflow, scope("one"), scope("two")]),
    }),
  ]);
  await reported(
    store,
    issueHint({ deliveryHistory: history([workflow, scope("one")]) }, 2),
  );
  expect(disputes(f).map(([, status]: readonly unknown[]) => status)).toEqual([
    "open",
  ]);
  expect(
    await report(
      store,
      issueHint({ deliveryHistory: history([scope("one"), scope("two")]) }, 3),
    ),
  ).toMatchObject({ ok: false });
  await readNow(store, issue, [
    issueRead({ deliveryHistory: history([workflow, scope("one")]) }),
  ]);
  expect(item(store, issue).historyCoverage).toBe("unknown");
  await readNow(store, issue, [
    issueRead({
      deliveryHistory: history([workflow, scope("one"), scope("two")]),
    }),
  ]);
  expect(item(store, issue).historyCoverage).toBe("complete");
});

test("a review claimed again after the source left it out counts again", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  await reported(store, approvalHint(["one", "two"], 1));
  await readNow(store, pull, [
    pullRead({ approvalEvidence: approvedBy(["one"]) }),
  ]);
  await reported(store, approvalHint(["one"], 2));
  expect(disputes(f)).toEqual([]);
  await reported(store, approvalHint(["one", "two"], 3));
  await reported(store, approvalHint(["one"], 4));
  expect(disputes(f)).toEqual([[HISTORY, "open"]]);
});

test("a review the source states in part of its history counts again", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  await reported(store, approvalHint(["one", "two"], 1));
  await readNow(store, pull, [
    pullRead({ approvalEvidence: approvedBy(["one"]) }),
  ]);
  await readNow(store, pull, [
    pullRead({
      approvalEvidence: { ...approvedBy(["two"]), coverage: "partial" },
    }),
  ]);
  await reported(store, approvalHint(["one"], 2));
  expect(disputes(f)).toEqual([[HISTORY, "open"]]);
});

test("a connector may leave out a workflow change the source does not have", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  const history = (ids: readonly string[]) => ({
    coverage: "complete" as const,
    events: ids.map((eventId) => ({
      eventKind: "workflow" as const,
      eventId,
      revision: 1,
      occurredAtMs: eventId === "started" ? 800 : 900,
      state: "Todo",
    })),
  });
  const claim = (ids: readonly string[], sourceRevision: number) =>
    issueHint({ deliveryHistory: history(ids) }, sourceRevision);
  await reported(store, claim(["started", "moved"], 1));
  expect(await report(store, claim(["started"], 2))).toMatchObject({
    ok: false,
  });
  await readNow(store, issue, [
    issueRead({ deliveryHistory: history(["started"]) }),
  ]);
  await reported(store, claim(["started"], 3));
  expect(item(store, issue).historyCoverage).toBe("complete");
  expect(await report(store, claim(["moved"], 4))).toMatchObject({ ok: false });
});

test("an issue's disputed history is settled the same way", async () => {
  using f = recoveryFixture();
  using store = await open(f);
  const history = (ids: readonly string[]) => ({
    coverage: "complete" as const,
    events: [
      {
        eventKind: "workflow" as const,
        eventId: "started",
        revision: 1,
        occurredAtMs: 800,
        state: "Todo",
      },
      ...ids.map((eventId) => ({
        eventKind: "scope" as const,
        eventId,
        revision: 1,
        occurredAtMs: 900,
        criteriaDigest: REQUIREMENTS,
        requiredPulls: [],
      })),
    ],
  });
  await reported(
    store,
    issueHint({ deliveryHistory: history(["one", "two"]) }, 1),
  );
  await reported(store, issueHint({ deliveryHistory: history(["one"]) }, 2));
  expect(item(store, issue).historyCoverage).toBe("unknown");
  await readNow(
    store,
    issue,
    [issueRead({ deliveryHistory: history(["one"]) })],
    {
      coverage: "partial",
    },
  );
  expect(item(store, issue).historyCoverage).toBe("unknown");
  expect(disputes(f).map(([, status]: readonly unknown[]) => status)).toEqual([
    "open",
  ]);
  await readNow(store, issue, [
    issueRead({ deliveryHistory: history(["one"]) }),
  ]);
  expect(item(store, issue).historyCoverage).toBe("complete");
  await reported(store, issueHint({ deliveryHistory: history(["one"]) }, 3));
  expect(disputes(f).map(([, status]: readonly unknown[]) => status)).toEqual([
    "open",
    "settled",
  ]);
});

const EVENT = "p,family,entity,revision,binding,occurred_ms,body";

test("a dispute and its settlement survive a restore from the recovery log", async () => {
  using f = recoveryFixture();
  {
    using reader = recoveryFixture();
    using store = await open(reader);
    await reported(store, approvalHint(["one", "two"], 1));
    await reported(store, approvalHint(["one"], 2));
    const insert = f.db.query(
      `INSERT INTO event_record (${EVENT}) VALUES (?,?,?,?,?,?,?)`,
    );
    for (const row of reader.db
      .query<never, []>(`SELECT ${EVENT} FROM event_record`)
      .values())
      insert.run(...(row as string[]));
  }
  const databasePath = join(f.dir, "genesis.sqlite");
  f.db.query("VACUUM INTO ?").run(databasePath);
  using hub = await open(f);
  const read = (evidence: ReturnType<typeof approvedBy>) =>
    hub.recordTrustedRead(
      readCommit(hub.captureSourceTarget(pull), [
        pullRead({ approvalEvidence: evidence }),
      ]),
    );
  const restore = async (name: string) => {
    const copy = join(f.dir, name);
    {
      using genesis = databaseAt(databasePath);
      genesis.query("VACUUM INTO ?").run(copy);
    }
    const next = await recoverHubStorage(
      { ...f.config, databasePath: copy },
      {
        log: f.anchor,
        coordinator: f.anchor,
        expectedFence: hub.fence,
        reason: "restore",
        now: () => 4_000,
      },
    );
    if (!next.ok) assert.fail(next.code);
    using recovered = next.value;
    using db = databaseAt(copy, { readonly: true });
    return {
      disputes: disputes({ db }),
      events: db
        .query(
          `SELECT ${EVENT} FROM event_record ORDER BY family,entity,revision`,
        )
        .values(),
      emitted: emitted(recovered, 2_000),
    };
  };
  expect(await read(approvedBy(["one"]))).toEqual(accepted);
  const restored = await restore("settled.sqlite");
  expect(restored.disputes).toEqual([
    [HISTORY, "open"],
    [HISTORY, "settled"],
  ]);
  expect(restored.events).toEqual(
    f.db
      .query(
        `SELECT ${EVENT} FROM event_record ORDER BY family,entity,revision`,
      )
      .values(),
  );
  expect(restored.emitted.ok).toBe(true);
  expect(restored.emitted).toEqual(emitted(hub, 2_000));
});

test("recovered storage keeps an open dispute until a whole read settles it", async () => {
  using f = recoveryFixture();
  f.db.run(
    `INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
      VALUES (?,'connector-dispute',?,2,?,1000,'{}')`,
    [pull.partition, HISTORY, pull.target],
  );
  using hub = await open(f);
  for (const [coverage, status] of [
    ["partial", [null]],
    ["complete", [null, "settled"]],
  ] as const) {
    expect(
      await hub.recordTrustedRead(
        readCommit(hub.captureSourceTarget(pull), [
          pullRead({
            approvalEvidence: { ...approvedBy(["one"]), coverage },
          }),
        ]),
      ),
    ).toEqual(accepted);
    expect(disputes(f).map(([, kept]: readonly unknown[]) => kept)).toEqual([
      ...status,
    ]);
  }
});
