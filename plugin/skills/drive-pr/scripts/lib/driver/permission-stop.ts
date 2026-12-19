/** A headless pass could not answer a tool permission and left before finishing. */
import { recordProbeStop } from "../status/probe-stop.ts";
import { formatAccountIdentity, type AccountIdentity } from "../identity.ts";
import { reportPassLeftovers } from "./restart.ts";
import { driverRuntime } from "./runtime.ts";
import { PASS_PERMISSION_REQUIRED_EXIT } from "./settings.ts";
import { measureStop } from "./stop-measure.ts";

/** The account a stop names: the identity the driver resolved for its own pass. */
function accountName(identity: AccountIdentity): string {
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
