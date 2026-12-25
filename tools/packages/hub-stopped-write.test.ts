// Scope: a write of unknown outcome whose work a person stopped while its
// machine stays away. A stop ends the attempt and settles no write, so the card
// stays for viewers who may see the machine, across a restart and a restore,
// until the write is settled or its machine is revoked.
import { copyFileSync, rmSync } from "node:fs";
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { copyDatabase } from "../../packages/hub/src/storage/copy.ts";
import {
  LAPSE_GRACE_MS,
  RESULT_AWAY_MS,
} from "../../packages/hub/src/storage/lapse.ts";
import {
  attemptOf,
  cardsOf,
  heldBy,
  issueLine,
  type Line,
  pullLine,
} from "./hub-away-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { REPO } from "./hub-offers-fixture.ts";
import { storeWork } from "./hub-work-fixture.ts";

const SLOW = 60_000;
const UNKNOWN = "Machine away with a write of unknown outcome: ";

/** A write of the open attempt, as the Hub keeps it. */
const storeWrite = (
  on: Line,
  id: string,
  target: object,
  status: string,
  proof: object = {},
) =>
  storeWork(on.hub, (db) => {
    db.run(
      `INSERT INTO effect VALUES ('work',?,?,1,?,'forge.write',?,'digest',1,?,?,1)`,
      [
        id,
        on.workId,
        id.padEnd(32, "0"),
        JSON.stringify({ repo: REPO, ...target }),
        status,
        JSON.stringify(proof),
      ],
    );
    db.run(
      `INSERT INTO effect_recovery(p,reservation,evidence_rev,evidence_deadline_ms)
        VALUES ('work',?,1,1)`,
      [id],
    );
  });
const openedPull = (on: Line) =>
  storeWrite(on, "a1", { action: "pr-open" }, "confirmed-applied", {
    appliedProof: { forgeRecordId: "7" },
  });
const unknownComment = (on: Line) =>
  storeWrite(on, "a2", { action: "comment" }, "possibly-sent");
/** As when the machine came back and saw that its write had arrived. */
const settleWrite = (on: Line) =>
  storeWork(on.hub, (db) =>
    db.run(
      "UPDATE effect SET status='confirmed-applied' WHERE reservation='a2'",
    ),
  );

/** Let the lease of the attempt be over for this long. */
function away(on: Line, ms: number) {
  const attempt = attemptOf(on);
  assert(attempt);
  on.scratch.advance(attempt.leaseExpiresAtMs + ms - on.scratch.clock.now());
}

const stop = async (on: Line) =>
  expect(
    await on.hub.hub.recordWorkControl({
      requestId: "stop-away",
      revision: 1,
      target: on.workId,
      action: "stop",
      actor: "operator",
    }),
  ).toMatchObject({ ok: true });
const releaseStop = (on: Line) =>
  storeWork(on.hub, (db) =>
    db.run("UPDATE control_request SET disposition='superseded'"),
  );

async function endStopped(on: Line) {
  expect(await on.hub.hub.lapseAttempts()).toMatchObject({
    value: [{ workId: on.workId, givenBack: false, targetsFreed: false }],
  });
  expect(attemptOf(on)?.terminal).toBe("released:stopped");
}

test(
  "the card stays through a stop, a restart and a restore, until its machine is revoked",
  async () => {
    await using on = await issueLine();
    const { hub } = on;
    const { host } = await heldBy(on);
    openedPull(on);
    unknownComment(on);
    const seen = () => cardsOf(on, [host.hostId]);
    away(on, RESULT_AWAY_MS);
    const [card, ...more] = seen();
    expect(more).toEqual([]);
    assert(card);
    expect(card.summary).toStartWith(UNKNOWN);
    const backup = `${hub.config.databasePath}.backup`;
    copyDatabase(hub.config.databasePath, backup);

    const stays = () => {
      expect(seen()).toEqual([card]);
      // One who may not see the machine is not told of its write.
      expect(cardsOf(on)).toEqual([]);
    };
    await stop(on);
    stays();
    await endStopped(on);
    stays();
    await hub.restart();
    stays();
    // The copy is older than the stop: only the recovery log has the rest.
    await hub.restart(0, "restore", () => {
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(hub.config.databasePath + suffix, { force: true });
      copyFileSync(backup, hub.config.databasePath);
    });
    expect(attemptOf(on)?.terminal).toBe("released:stopped");
    stays();
    // Closing the issue settles no write either.
    await on.change(12, { state: "CLOSED" });
    expect(seen().map(({ inboxId }) => inboxId)).toEqual([card.inboxId]);

    expect(
      await hub.hub.revokeHost({ hostId: host.hostId }, "decommission"),
    ).toMatchObject({ ok: true });
    // Now the write has a card of its own, on which its owner decides.
    expect(seen()).toEqual([
      expect.objectContaining({ category: "escalated-effect" }),
    ]);
    expect(
      await hub.hub.resolveEffect({
        reservationId: "a2",
        invocationId: "a2".padEnd(32, "0"),
        operatorId: "owner",
        decision: "absent",
        externalCheckSummary: "No such comment.",
        senderExclusionProof: "The machine is switched off.",
        destinationExclusionProof: "The comment is not on GitHub.",
      }),
    ).toMatchObject({ ok: true });
    expect(seen()).toEqual([]);
  },
  SLOW,
);

test(
  "the card leaves when the write is settled, whether the stop still stands or not",
  async () => {
    for (const isReleased of [false, true]) {
      await using on = await issueLine();
      const { host } = await heldBy(on);
      openedPull(on);
      unknownComment(on);
      away(on, RESULT_AWAY_MS);
      await stop(on);
      await endStopped(on);
      if (isReleased) releaseStop(on);
      const ids = () => cardsOf(on, [host.hostId]).map((card) => card.inboxId);
      expect(ids()).toEqual([`away:${on.workId}:1`]);
      settleWrite(on);
      expect(ids()).toEqual([]);
    }
  },
  SLOW,
);

test(
  "work stopped within the hour has the card once the hour is over",
  async () => {
    await using on = await issueLine();
    const { host } = await heldBy(on);
    openedPull(on);
    unknownComment(on);
    const attempt = attemptOf(on);
    assert(attempt);
    const dueAtMs = attempt.leaseExpiresAtMs + RESULT_AWAY_MS;
    away(on, LAPSE_GRACE_MS);
    await stop(on);
    await endStopped(on);
    expect(cardsOf(on, [host.hostId])).toEqual([]);
    // Only time passes until then, so a reader has to be woken for it.
    expect(on.hub.hub.dashboardDeadline(dueAtMs - 1)).toBe(dueAtMs);
    away(on, RESULT_AWAY_MS - 1);
    expect(cardsOf(on, [host.hostId])).toEqual([]);
    on.scratch.advance(1);
    expect(cardsOf(on, [host.hostId])).toEqual([
      expect.objectContaining({ summary: expect.stringMatching(UNKNOWN) }),
    ]);
    settleWrite(on);
    expect(on.hub.hub.dashboardDeadline(dueAtMs - 1)).not.toBe(dueAtMs);
  },
  SLOW,
);

test(
  "a stop gives up the result of a repair round, and its card then names the write",
  async () => {
    await using on = await pullLine("offerRound");
    const { host } = await heldBy(on);
    unknownComment(on);
    away(on, RESULT_AWAY_MS);
    const seen = () => cardsOf(on, [host.hostId]);
    const held = seen();
    expect(held).toEqual([
      expect.objectContaining({
        summary: expect.stringMatching(
          "Machine away with an unpublished result: ",
        ),
      }),
    ]);
    await stop(on);
    const named = [
      { ...held[0], summary: expect.stringMatching(UNKNOWN) },
    ] as unknown[];
    expect(seen()).toEqual(named as typeof held);
    expect(cardsOf(on)).toEqual([]);
    await endStopped(on);
    expect(seen()).toEqual(named as typeof held);
    settleWrite(on);
    expect(seen()).toEqual([]);
  },
  SLOW,
);

test(
  "no Retry is offered beside the card, because the Hub would refuse it",
  async () => {
    await using on = await issueLine();
    const { host } = await heldBy(on);
    unknownComment(on);
    storeWork(on.hub, (db) =>
      db.run("UPDATE work_order SET remaining=0 WHERE work_id=?", [on.workId]),
    );
    away(on, RESULT_AWAY_MS);
    await stop(on);
    await endStopped(on);
    releaseStop(on);
    expect(on.hub.hub.workItem(on.workId, [String(REPO_ID)])?.controls).toEqual(
      [],
    );
    const ids = () => cardsOf(on, [host.hostId]).map((card) => card.inboxId);
    expect(ids()).toEqual([`away:${on.workId}:1`]);
    // Whoever sees the whole fleet also sees the write of a revoked machine.
    expect(
      await on.hub.hub.revokeHost({ hostId: host.hostId }, "decommission"),
    ).toMatchObject({ ok: true });
    const fleet = () => cardsOf(on, ["another"]).map((card) => card.category);
    expect(fleet()).toEqual(["escalated-effect"]);
    settleWrite(on);
    expect(ids()).toEqual([`exhausted:${on.workId}:1`]);
    expect(fleet()).toEqual(["budget-exhausted"]);
  },
  SLOW,
);
