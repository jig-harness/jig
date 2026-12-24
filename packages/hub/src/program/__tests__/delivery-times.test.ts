// Scope: how long deliveries took to have an effect over the last hour (#4245).
import { expect, test } from "bun:test";
import { createDeliveryTimes, itemsKey } from "../delivery-times.ts";

const MINUTE = 60_000;
const START = 100 * 60 * MINUTE;
const PARTITION = 'repo:["github.com","101"]';
const pull = (watermark: number) => ({
  partition: PARTITION,
  target: '["pull",7]',
  watermark,
});
const KEY = itemsKey(PARTITION, null);

function open(receivedAt: (sinceMs: number) => readonly number[]) {
  const clock = { now: START };
  const times = createDeliveryTimes({
    nowMs: () => clock.now,
    receivedAt: (_captured, sinceMs) => receivedAt(sinceMs),
  });
  return { clock, times };
}

test("each time runs from the delivery's own receipt, and the last hour counts whole", () => {
  let received: readonly number[] = [START - 2_000, START - 10_000];
  const { clock, times } = open(() => received);
  expect(times.lastHour([KEY])).toBeUndefined();
  times.covered(pull(2));
  expect(times.lastHour([KEY])).toEqual({
    count: 2,
    averageMs: 6_000,
    slowestMs: 10_000,
  });

  // Many more than any list of samples would hold.
  received = Array.from({ length: 500 }, () => clock.now - 1_000);
  for (let read = 0; read < 100; read += 1) times.covered(pull(3 + read));
  expect(times.lastHour([KEY])?.count).toBe(50_002);
  expect(times.lastHour([KEY])?.slowestMs).toBe(10_000);
  expect(times.lastHour([itemsKey(PARTITION, "team")])).toBeUndefined();

  // A minute counts until all of it is older than an hour.
  clock.now = START + 60 * MINUTE + 30_000;
  expect(times.lastHour([KEY])?.count).toBe(50_002);
  clock.now = START + 61 * MINUTE;
  expect(times.lastHour([KEY])).toBeUndefined();
});

test("a read that no delivery asked for measures nothing", () => {
  const asked: number[] = [];
  const { times } = open((sinceMs) => {
    asked.push(sinceMs);
    return [];
  });
  times.covered(pull(0));
  expect(asked).toEqual([]);
  times.covered(pull(1));
  expect(asked).toEqual([START - 60 * MINUTE]);
  expect(times.lastHour([KEY])).toBeUndefined();
});

test("a storage that closes under the measurement stops nothing", () => {
  const { times } = open(() => {
    throw new Error("the storage is closed");
  });
  expect(() => times.covered(pull(1))).not.toThrow();
  expect(times.lastHour([KEY])).toBeUndefined();
});
