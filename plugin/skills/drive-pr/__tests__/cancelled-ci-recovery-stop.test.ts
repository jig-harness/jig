import { expect, test } from "bun:test";
import { recordCancelledCiRecoveryStop } from "../scripts/lib/driver/not-settled-stop.ts";
import { driverRuntime } from "../scripts/lib/driver/runtime.ts";

test("records the failed cancelled-CI recovery read in its probe", () => {
  const before = driverRuntime.stopProbe;
  try {
    recordCancelledCiRecoveryStop({
      read: "workflow runs",
      class: "unreachable",
      reason: "the forge did not respond",
    });
    expect(driverRuntime.stopProbe).toMatchObject({
      state: "CANCELLED_CI_RECOVERY_READ_FAILED",
      reason:
        "cancelled-CI recovery workflow runs read failed (unreachable) after its retry: the forge did not respond",
    });
  } finally {
    driverRuntime.stopProbe = before;
  }
});
