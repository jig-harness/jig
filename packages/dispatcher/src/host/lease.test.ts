import { expect, mock, test } from "bun:test";
import { ReservationWaitEnded, untilRead } from "./lease.ts";

test("a reserved pickup launch uses cutoff cleanup when its lease expires", async () => {
  const cutoff = new AbortController();
  const outcome = { state: "not-started", code: "reserved" };
  const retry = mock();
  const ask = async () => {
    cutoff.abort("lease-expired");
    return outcome;
  };
  await expect(
    untilRead(ask, cutoff.signal, undefined, retry),
  ).rejects.toBeInstanceOf(ReservationWaitEnded);
  expect(retry).not.toHaveBeenCalled();
});

test("a reserved pickup launch during shutdown keeps the ledger outcome", async () => {
  const outcome = { state: "not-started", code: "reserved" };
  const signal = AbortSignal.abort("host-shutdown");
  const retry = mock();
  await expect(
    untilRead(async () => outcome, signal, undefined, retry),
  ).resolves.toBe(outcome);
  expect(retry).not.toHaveBeenCalled();
});
