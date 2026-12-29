/** A headless pass could not answer a tool permission and left before finishing. */
import { readRecord } from "../../../../../dispatch/lib/launches.ts";
import { swallow } from "../../../../../shared/errors.ts";
import { launchOf } from "../../../../../shared/launched-session.ts";
import { recordProbeStop } from "../status/probe-stop.ts";
import { formatAccountIdentity, type AccountIdentity } from "../identity.ts";
import { reportPassLeftovers } from "./restart.ts";
import { driverRuntime } from "./runtime.ts";
import { PASS_PERMISSION_REQUIRED_EXIT } from "./settings.ts";
import { measureStop } from "./stop-measure.ts";

/**
 * The account a stop names: the dispatcher's launch record when this pass was
 * launched that way, else the identity the driver resolved for a manual arm.
 * A manual drive has no launch record, but its pass bills the same account the
 * driver's own claim names.
 */
function accountName(identity: AccountIdentity): string {
  const launch = launchOf(process.env);
  if (launch !== null) {
    try {
      const account = readRecord(launch)?.account;
      if (account !== undefined && account !== "") return account;
    } catch (error) {
      swallow(error, "the permission stop's launch account could not be read");
    }
  }
  return identity.account ?? formatAccountIdentity(identity);
}

export async function stopOnPermission(
  tool: string,
  round: number,
  identity: AccountIdentity,
): Promise<number> {
  const code = PASS_PERMISSION_REQUIRED_EXIT;
  const reason = `round ${round} on ${accountName(identity)} stopped because ${tool} requested input in a headless pass`;
  await reportPassLeftovers("What the pass left in the tree:");
  driverRuntime.stopLeftWork = await measureStop();
  driverRuntime.stopProbe = recordProbeStop(code, {
    state: "PASS_PERMISSION_REQUIRED",
    reason,
  });
  return code;
}
