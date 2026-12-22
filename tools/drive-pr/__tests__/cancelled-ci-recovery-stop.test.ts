import { expect, test } from "bun:test";
import { recordCancelledCiRecoveryStop } from "../../../packages/harness/src/skills/drive-pr/lib/driver/not-settled-stop.ts";
import { driverRuntime } from "../../../packages/harness/src/skills/drive-pr/lib/driver/runtime.ts";

test("records the failed cancelled-CI recovery read in its probe", () => {
  const before = driverRuntime.stopProbe;
  try {
    recordCancelledCiRecoveryStop({
      read: "workflow runs",
      class: "unreachable",
      reason: "the forge did not respond",
      attempts: 2,
    });
    expect(driverRuntime.stopProbe).toMatchObject({
      state: "CANCELLED_CI_RECOVERY_READ_FAILED",
      reason:
        "cancelled-CI recovery workflow runs read failed after 2 attempts (unreachable): the forge did not respond",
    });
  } finally {
    driverRuntime.stopProbe = before;
  }
});
