import { expect, test } from "bun:test";
import { INBOX_MESSAGE_LIFETIME_MS } from "@jig/protocol/inbox-post";
import { createScriptedClock } from "../../core/__tests__/scripted-clock.ts";
import { startInboxUpkeep } from "../inbox-upkeep.ts";

test("upkeep expires Inbox messages without any Inbox traffic, a batch at a time, and again on every pass", async () => {
  const clock = createScriptedClock();
  const asked: number[] = [];
  let waiting = 2;
  const drained = Promise.withResolvers<void>();
  await using _upkeep = startInboxUpkeep({
    clock,
    storage: {
      async expireInboxMessages(throughMs) {
        asked.push(throughMs);
        // Two full batches, then nothing left this pass.
        if (waiting > 0) {
          waiting -= 1;
          return 50;
        }
        drained.resolve();
        return 0;
      },
    },
    onDefect: ({ cause }) => {
      expect.unreachable(cause);
    },
  });
  await clock.advance(60_000);
  await drained.promise;
  expect(asked).toHaveLength(3);
  expect(new Set(asked).size).toBe(1);
  expect(asked[0]).toBe(clock.wallMs() - INBOX_MESSAGE_LIFETIME_MS);

  const before = asked.length;
  await clock.advance(600_000);
  for (let turn = 0; turn < 50 && asked.length === before; turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 0));
  expect(asked.length).toBeGreaterThan(before);
});

test("a failed pass is a defect, and the next pass runs", async () => {
  const clock = createScriptedClock();
  const causes: string[] = [];
  let passes = 0;
  const second = Promise.withResolvers<void>();
  await using _upkeep = startInboxUpkeep({
    clock,
    storage: {
      async expireInboxMessages() {
        passes += 1;
        if (passes === 1) throw new Error("unavailable");
        second.resolve();
        return 0;
      },
    },
    onDefect: ({ cause }) => causes.push(cause),
  });
  await clock.advance(60_000);
  await clock.advance(600_000);
  await second.promise;
  expect(causes).toHaveLength(1);
});
