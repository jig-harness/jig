import { expect, test } from "bun:test";
import { evaluateEligibility } from "../../packages/hub/src/core/eligibility/index.ts";
import { LAPSE_GRACE_MS } from "../../packages/hub/src/storage/lapse.ts";
import { assignment, branch } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  offerToRunner,
  open,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";

const ISSUE = "issue:tracker::item";
const PULL = "pull:forge:repository:1";
const LEASE_MS = 1_000;

function budget(f: Fixture) {
  return f.db
    .query<{ remaining: number; next_due: number | null }, []>(
      "SELECT remaining,next_due FROM work_order",
    )
    .get();
}

/** Set up an admitted effect at the point where its host stops. */
function recordEffect(
  f: Fixture,
  workId: string,
  attempt: number,
  kind: "launch" | "tracker.write" = "launch",
  status = "settled",
) {
  f.db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,
      target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES ('work',?,?,?,?,?,'{}','digest',900,?,'{}',220)`,
    [
      `reservation-${kind}-${attempt}`,
      workId,
      attempt,
      String(kind === "launch" ? attempt : 9).repeat(32),
      kind,
      status,
    ],
  );
}

async function world(workId = ISSUE) {
  const f = recoveryFixture();
  let nowMs = 220;
  const hub = await open(f, { now: () => nowMs });
  const first = await offerToRunner(hub, runner, 1_000_000, workId);
  const grant = (attempt: number) =>
    hub.claimWork({
      ...first,
      id: `wire-${attempt}`,
      idempotencyKey: `claim-${attempt}`,
      offerId: attempt === 1 ? first.offerId : "offer-2",
      leaseId: `lease-${attempt}`,
      evaluationGeneration: attempt,
      nowMs,
      expiresAtMs: nowMs + LEASE_MS,
    });
  const offerAgain = async () => {
    const offer = f.db
      .query<{ payload: string }, []>("SELECT payload FROM offer")
      .get();
    if (!offer) throw new Error("Missing first offer");
    const { inputs } = JSON.parse(offer.payload);
    return hub.recordWorkOffer({
      ...runner,
      workId,
      offerId: "offer-2",
      target: "target",
      evidenceRevision: 1,
      evaluation: 2,
      remaining: 1,
      expiresAtMs: nowMs + 500,
      targets: [branch, assignment],
      inputs,
    });
  };
  return {
    f,
    grant,
    offerAgain,
    now: () => nowMs,
    release: (attempt: number, id = `shutdown-${attempt}`) =>
      hub.releaseLease({
        ...runner,
        id,
        idempotencyKey: id,
        authorityGeneration: 1,
        workId,
        attempt,
        leaseId: `lease-${attempt}`,
        reason: "host-shutdown",
        nowMs,
      }),
    lapse: () => {
      nowMs += LEASE_MS + LAPSE_GRACE_MS;
      return hub.lapseAttempts();
    },
    [Symbol.dispose]() {
      hub[Symbol.dispose]();
      f[Symbol.dispose]();
    },
  };
}

function evaluate(f: Fixture, nowMs: number) {
  const repo = "sample/widgets";
  const baseSha = "a".repeat(40);
  return evaluateEligibility({
    nowMs,
    repos: [
      {
        repo,
        enrolled: true,
        coordinatorGranted: true,
        defaultBranchSha: baseSha,
      },
    ],
    items: [
      {
        workId: ISSUE,
        repo,
        itemId: "item",
        actionKind: "pickup",
        target: { targetKind: "pickup", itemId: "item", baseSha },
        state: "ready",
        evidenceRevision: 1,
        evaluationGeneration: 1,
        remainingAttempts: budget(f)?.remaining ?? 0,
      },
    ],
  });
}

test.each([
  ["shutdown", "shutdown"],
  ["shutdown", "lapse"],
  ["lapse", "shutdown"],
] as const)(
  "an issue gets one try back across %s then %s",
  async (first, second) => {
    using w = await world();
    const end = async (how: "shutdown" | "lapse", attempt: number) => {
      if (how === "shutdown") {
        expect(await w.release(attempt)).toMatchObject({
          ok: true,
          value: { exclusivityStillHeld: false },
        });
      } else {
        expect(await w.lapse()).toMatchObject({
          ok: true,
          value: [{ attempt, givenBack: attempt === 1 }],
        });
      }
    };

    expect(await w.grant(1)).toMatchObject({ ok: true, value: { attempt: 1 } });
    recordEffect(w.f, ISSUE, 1);
    expect(evaluate(w.f, w.now()).waiting).toMatchObject([
      { reasons: [{ code: "budget-exhausted" }] },
    ]);
    await end(first, 1);
    expect(budget(w.f)).toMatchObject({ remaining: 1 });
    if (first === "shutdown") expect(budget(w.f)?.next_due).toBe(w.now());
    expect(evaluate(w.f, w.now()).offers).toMatchObject([{ workId: ISSUE }]);

    expect(await w.offerAgain()).toMatchObject({ ok: true });
    expect(await w.grant(2)).toMatchObject({ ok: true, value: { attempt: 2 } });
    recordEffect(w.f, ISSUE, 2);
    if (first === "shutdown") {
      // Even a release sent with a new key cannot return a try a second time.
      expect(await w.release(1, "late-release")).toMatchObject({ ok: true });
      expect(budget(w.f)?.remaining).toBe(0);
    }
    await end(second, 2);
    expect(budget(w.f)?.remaining).toBe(0);
    expect(evaluate(w.f, w.now()).waiting).toMatchObject([
      { reasons: [{ code: "budget-exhausted" }] },
    ]);
  },
);

test.each(["pull request", "proposal", "unsettled write"] as const)(
  "a host shutdown keeps the spent try with %s",
  async (kind) => {
    const workId = kind === "pull request" ? PULL : ISSUE;
    using w = await world(workId);
    expect(await w.grant(1)).toMatchObject({ ok: true });
    recordEffect(w.f, workId, 1);
    if (kind === "proposal")
      w.f.db.run("UPDATE attempt SET proposal='{}' WHERE p='work'");
    if (kind === "unsettled write")
      recordEffect(w.f, workId, 1, "tracker.write", "possibly-sent");

    expect(await w.release(1)).toMatchObject({
      ok: true,
      value: { exclusivityStillHeld: kind === "unsettled write" },
    });
    expect(budget(w.f)).toEqual({ remaining: 0, next_due: null });
  },
);

test("an unsettled launch keeps its targets while shutdown returns the try", async () => {
  using w = await world();
  expect(await w.grant(1)).toMatchObject({ ok: true });
  recordEffect(w.f, ISSUE, 1, "launch", "running");

  expect(await w.release(1)).toMatchObject({
    ok: true,
    value: { exclusivityStillHeld: true },
  });
  expect(budget(w.f)).toEqual({ remaining: 1, next_due: w.now() });
});
