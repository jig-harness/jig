import { expect, mock, test } from "bun:test";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { refusedEnd } from "./cut-off.ts";
import { type Grant, refusesWork } from "./hub.ts";
import type { Slot } from "./slot.ts";

test.each([
  ["stale-revision", true],
  ["stale-evidence", true],
  // The Hub also says it of a work's repository.
  ["outside-scope", true],
  ["credential-revoked", false],
  ["incarnation-fenced", false],
  ["credential-suspended", false],
  ["instance-mismatch", false],
  // Asked again a few times first, so by then the host's clock is wrong.
  ["signature-expired", false],
])("whether %s is about the work and not its host: %p", (code, isWork) => {
  expect(refusesWork(new HubRefusal(code, "No"))).toBe(isWork);
});

test("an error that is no refusal is about no work", () => {
  expect(refusesWork(new TypeError("A mistake"))).toBe(false);
});

test.each([
  ["work-stopped", "stopped"],
  ["lease-lost", "refused-before-launch"],
] as const)(
  "a refusal after %s gives the lease back as %s",
  (why, releaseReason) => {
    const grant = { workId: "pull:1", attempt: 2 } as Grant;
    const slot = { read: () => undefined } as unknown as Slot;
    const log = mock();
    const refusal = new HubRefusal("stale-revision", "It moved");
    expect(
      refusedEnd({ slot, grant }, refusal, AbortSignal.abort(why), log),
    ).toBe(releaseReason);
    expect(log).toHaveBeenCalledWith("attempt-refused", {
      workId: "pull:1",
      attempt: 2,
      code: "stale-revision",
      reason: "It moved",
    });
  },
);
