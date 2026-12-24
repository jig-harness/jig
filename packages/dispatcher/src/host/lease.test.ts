import { expect, mock, test } from "bun:test";
import { EnrollmentFailure } from "@jig/protocol/enrollment-failure";
import { ReservationWaitEnded, untilHubRead, untilRead } from "./lease.ts";
import { ProgramFailed } from "./process.ts";

test.each([
  ["lease-expired", "lease-lapsed"],
  ["lease-lost", "lease-lapsed"],
  ["work-stopped", "stopped"],
  ["host-shutdown", "host-shutdown"],
])(
  "a Hub read preserves the %s cancellation",
  async (reason, releaseReason) => {
    const cutoff = new AbortController();
    const read = mock(async () => {
      cutoff.abort(reason);
      throw new EnrollmentFailure("hub-unreachable", "The Hub did not answer");
    });
    await expect(untilHubRead(read, cutoff.signal)).rejects.toMatchObject({
      releaseReason,
    });
    expect(read).toHaveBeenCalledTimes(1);
  },
);

test("renewing the lease cannot extend the evidence read deadline", async () => {
  const deadline = new AbortController();
  const read = mock(async () => {
    deadline.abort();
    throw new EnrollmentFailure("hub-unreachable", "The Hub did not answer");
  });
  await expect(
    untilHubRead(read, AbortSignal.timeout(100), deadline.signal),
  ).rejects.toThrow(new ProgramFailed("The Hub evidence read timed out"));
  expect(read).toHaveBeenCalledTimes(1);
});

test("an evidence subprocess cancelled by shutdown reports that shutdown", async () => {
  const cutoff = new AbortController();
  const read = mock(async () => {
    cutoff.abort("host-shutdown");
    throw new ProgramFailed("The forge process was cancelled");
  });
  await expect(untilHubRead(read, cutoff.signal)).rejects.toMatchObject({
    releaseReason: "host-shutdown",
  });
  expect(read).toHaveBeenCalledTimes(1);
});

test("a failed evidence read propagates unexpected errors unchanged", async () => {
  const error = new Error("Evidence reader failed");
  const read = mock(async () => {
    throw error;
  });
  await expect(untilHubRead(read, new AbortController().signal)).rejects.toBe(
    error,
  );
  expect(read).toHaveBeenCalledTimes(1);
});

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
