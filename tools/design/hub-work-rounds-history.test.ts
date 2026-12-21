// Scope: the rounds of one pull worked out by hand, from its reads to what is
// left of them once their time is over.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  ALPHA,
  DAY,
  HOUR,
  NOON,
  startedHub,
} from "./hub-measurement-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";
import { approvedBy, sha } from "./hub-storage-read-fixture.ts";

test("a forced-back head is a round of its own, and rounds whose reads are gone are named", async () => {
  using f = recoveryFixture();
  const clock = { ms: NOON };
  const m = await startedHub(f, clock);
  using _hub = m.hub;
  const reader = await m.grantReader(["owner/repository", "owner/other"]);
  const rounds = () => {
    const answer = m.hub.workRounds(reader, "pull:forge:repository:7");
    assert(answer.ok, "expected the rounds");
    return {
      keptFromMs: answer.keptFromMs,
      spans: answer.rounds.map(({ headSha, startedAtMs, endedAtMs }) => [
        headSha.slice(0, 1),
        (startedAtMs - NOON) / HOUR,
        endedAtMs === null ? null : (endedAtMs - NOON) / HOUR,
      ]),
    };
  };
  const facts = { approvalEvidence: approvedBy([]) };
  for (const [hour, head] of [
    [1, "a"],
    [2, "c"],
    [4, "a"],
  ] as const) {
    clock.ms = NOON + hour * HOUR;
    await m.readPull(ALPHA, { ...facts, headSha: sha(head) });
  }
  expect(rounds()).toEqual({
    keptFromMs: null,
    spans: [
      ["a", 0, 2],
      ["c", 2, 4],
      ["a", 4, null],
    ],
  });
  clock.ms = NOON + 6 * HOUR;
  await m.readPull(ALPHA, {
    ...facts,
    headSha: sha("a"),
    state: "merged",
    landed: {
      eventId: "merge",
      revision: 1,
      occurredAtMs: NOON + 5 * HOUR,
      beforeSha: sha("b"),
      afterSha: sha("e"),
    },
  });
  expect(rounds().spans.at(-1)).toEqual(["a", 4, 5]);

  // Only the last read is kept after its time. It must not pass for the one
  // round of a pull that is still open.
  clock.ms = NOON + 40 * DAY;
  await m.settle();
  expect(rounds()).toEqual({
    keptFromMs: NOON + 6 * HOUR,
    spans: [["a", 6, 6]],
  });
});
