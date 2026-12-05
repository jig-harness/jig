/** A headless pass could not answer a tool permission and left before finishing. */
import { readRecord } from "../../../../../dispatch/lib/launches.ts";
import { swallow } from "../../../../../shared/errors.ts";
import { launchOf } from "../../../../../shared/launched-session.ts";
import { recordProbeStop } from "../status/probe-stop.ts";
import { reportPassLeftovers } from "./restart.ts";
import { driverRuntime } from "./runtime.ts";
import { PASS_PERMISSION_REQUIRED_EXIT } from "./settings.ts";
import { measureStop } from "./stop-measure.ts";

function accountName(): string {
  const launch = launchOf(process.env);
  if (launch !== null) {
    try {
      return readRecord(launch)?.account ?? "the pass account";
    } catch (error) {
      swallow(error, "the permission stop's launch account could not be read");
    }
  }
  return "the pass account";
}

export async function stopOnPermission(
  tool: string,
  round: number,
): Promise<number> {
  const code = PASS_PERMISSION_REQUIRED_EXIT;
  const reason = `round ${round} on ${accountName()} stopped because ${tool} requested input in a headless pass`;
  await reportPassLeftovers("What the pass left in the tree:");
  driverRuntime.stopLeftWork = await measureStop();
  driverRuntime.stopProbe = recordProbeStop(code, {
    state: "PASS_PERMISSION_REQUIRED",
    reason,
  });
  return code;
}
