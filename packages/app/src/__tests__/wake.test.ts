import { expect, test } from "bun:test";
import { onWake } from "../wake.ts";
import { until } from "./dom.ts";

test("a device that slept wakes the page once, and a slow timer does not", async () => {
  const lifetime = new AbortController();
  let now = 1_000;
  let reads = 0;
  let wakes = 0;
  onWake(
    () => {
      wakes += 1;
    },
    lifetime.signal,
    () => {
      reads += 1;
      return now;
    },
    1,
  );
  const tick = () => {
    const from = reads;
    return until(() => reads > from + 1);
  };
  now += 9_000;
  await tick();
  expect(wakes).toBe(0);
  now += 60_000;
  await tick();
  expect(wakes).toBe(1);
  lifetime.abort();
  now += 60_000;
  await Bun.sleep(10);
  expect(wakes).toBe(1);
});
