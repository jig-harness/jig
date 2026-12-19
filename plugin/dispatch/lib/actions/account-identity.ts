/**
 * The identity check before a launch: the drive's own resolver on the
 * account's environment, then, for a Claude subscription, its sign-in. A
 * provider account's identity is derived from its credential reference, so
 * its check needs no secret: the tick never runs the credential command,
 * and the launch's wrapper resolves the credential once
 * (`provider-launch.ts`).
 */
import { harnessNamed } from "../../../shared/agent-harness/index.ts";
import { claudeCode } from "../../../shared/agent-harness/claude-code.ts";
import { SIGN_IN_TIMEOUT_SEC } from "../claude-sign-in.ts";
import { checkIdentity, type IdentityCheck, type Slots } from "../accounts.ts";
import type { LaneWait } from "../types.ts";
import { prelaunchSignIn } from "./account-sign-in.ts";
import { settleMs, timeLeftMs } from "./launch-deadline.ts";
import type { ApplyState } from "./launch.ts";
import { withheldNames } from "../../../shared/machine-file/credential-env.ts";

/** An identity check's answer, or that the tick has no time for one: a deferral, not a verdict on the account. */
export type IdentityAnswer =
  | IdentityCheck
  | { waits: string; waitsOn: LaneWait };

export async function identityOf(
  state: ApplyState,
  slots: Slots,
): Promise<IdentityAnswer> {
  // Every identity check, including the one after an open, must leave the receipt's reserve intact,
  // and a resolver that must be killed takes its grace beyond the timeout.
  const timeoutSec = Math.ceil(state.machine.runtimeTimeoutMs / 1000);
  const left = timeLeftMs(state);
  if (left !== null && left < settleMs(state.machine.runtimeTimeoutMs))
    return {
      waits:
        "the tick deadline has no room for the identity check and its receipt; a later tick retries this one",
      waitsOn: "tick-deadline",
    };
  // Read afresh each time: a login file can change between two launches.
  const settings =
    state.runtime.name === "process"
      ? (state.machine.process ?? { envKeep: [] })
      : undefined;
  const identity = await checkIdentity(
    slots.account,
    timeoutSec,
    settings,
    withheldNames(state.machine),
  );
  const remaining = timeLeftMs(state);
  if (
    !identity.ok ||
    // A provider account has no login to probe: its credential is the wrapper's to resolve.
    slots.account.provider !== undefined ||
    harnessNamed(slots.account.vendor)?.capabilities.signInProbe !== true ||
    // prelaunchSignIn probes Claude Code's login; another harness needs its own probe first.
    slots.account.vendor !== claudeCode.name
  )
    return identity;
  return prelaunchSignIn(
    state,
    slots.account,
    identity,
    settings,
    remaining === null || remaining >= settleMs(SIGN_IN_TIMEOUT_SEC * 1000),
  );
}
