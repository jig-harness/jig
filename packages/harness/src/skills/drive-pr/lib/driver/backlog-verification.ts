/** Dispatch one bounded, existing-head-only carried-backlog verification pass. */
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { runRepairPass } from "./repair.ts";
import type { DriveRoundContext } from "./round-context.ts";
import {
  backlogVerificationTimeoutSeconds,
  type RepairDispatch,
  PASS_DEADLINE_EXIT,
  SINGLE_INSTANCE_LOCK_EXIT,
} from "./settings.ts";
import {
  type CircuitLimits,
  passDeadlineUnderCap,
  stopAtCeiling,
  wallClockReached,
} from "./circuit-breaker.ts";
import { readDriveState, rearmPass } from "./rearm.ts";
import { driverRuntime } from "./runtime.ts";
import { handleRepairProviderWall } from "./review-quota.ts";
import {
  claimBacklogVerification,
  releaseBacklogVerification,
} from "../state/backlog-verification-claims.ts";

interface Witness {
  head: string;
  keys: string[];
}

const FULL_SHA = /^[0-9a-f]{40}$/;

export function backlogVerificationFlags(context: DriveRoundContext): string[] {
  if (context.inheritedHead !== "" || context.uncommittedMeasured !== "")
    return [];
  return [
    "--backlog-verify",
    ...[...context.backlogVerificationHeads].flatMap((head) => [
      "--backlog-verify-after",
      head,
    ]),
  ];
}

function parseWitness(witness: unknown): Witness | null {
  if (witness === null || typeof witness !== "object") return null;
  const { head, keys } = witness as Record<string, unknown>;
  if (
    typeof head !== "string" ||
    !FULL_SHA.test(head) ||
    !Array.isArray(keys) ||
    keys.length === 0
  )
    return null;
  if (!keys.every((key) => typeof key === "string" && key !== "")) return null;
  return { head, keys };
}

/** Park at the persisted round count before a verification pass outlives its cap. */
function stopAtWallClock(context: DriveRoundContext): Promise<number> | null {
  const limits = context.circuit;
  return limits !== undefined && wallClockReached(limits)
    ? parkAtWallClock(limits, context.dryRun)
    : null;
}

async function parkAtWallClock(
  limits: CircuitLimits,
  dryRun: boolean,
): Promise<number> {
  const state = await readDriveState(limits.pr, true);
  if (state === null) return 1;
  return stopAtCeiling(limits, "wall-clock", state.rounds, dryRun);
}

/** The head's witness, or `null` when this drive may not act on it. */
function admissibleWitness(
  context: DriveRoundContext,
  status: Record<string, unknown>,
  raw: unknown,
): Witness | null {
  const witness = parseWitness(raw);
  const apiHead = (status.head as Record<string, unknown> | undefined)?.api;
  return witness === null ||
    witness.head !== apiHead ||
    context.backlogVerificationHeads.has(witness.head) ||
    context.inheritedHead !== "" ||
    context.uncommittedMeasured !== ""
    ? null
    : witness;
}

async function previewVerification(
  context: DriveRoundContext,
  witness: Witness,
): Promise<number | "continue"> {
  const stop = stopAtWallClock(context);
  if (stop !== null) return await stop;
  console.error(
    `(dry-run) would verify carried backlog at ${witness.head} (${witness.keys.join(", ")}) without a round or push`,
  );
  context.backlogVerificationHeads.add(witness.head);
  return "continue";
}

/**
 * Give back the claim of a pass that a provider wall or a tool permission
 * interrupted, before reporting it or a concurrent stop: a re-arm retries it.
 */
async function releaseInterruptedClaim(
  pr: string,
  head: string,
  result: Extract<RepairDispatch, { dispatched: true }>,
): Promise<boolean> {
  // runRepairPass reports either only after a witnessed pass end, also when
  // a mailbox stop sent during the pass takes precedence.
  if (
    (result.providerWall == null && result.permissionRequest == null) ||
    result.code === 5 ||
    driverRuntime.compromised !== ""
  )
    return true;
  try {
    await releaseBacklogVerification(pr, head);
    return true;
  } catch (error) {
    console.error(
      `drive.ts: could not give back the carried-backlog verification claim for ${head}`,
    );
    swallow(error, "release the carried-backlog verification claim");
    return false;
  }
}

/** What the drive does after a verification pass that ran. */
async function afterVerification(
  context: DriveRoundContext,
  result: Extract<RepairDispatch, { dispatched: true }>,
): Promise<number | "continue"> {
  if (result.postPassMailboxExit !== null) return result.postPassMailboxExit;
  if (driverRuntime.compromised !== "") return SINGLE_INSTANCE_LOCK_EXIT;
  if (result.postPassStop !== undefined) return result.postPassStop;
  if (result.timedOut) {
    // An unwitnessed termination leaves `runRepairPass`'s locks cleared, so
    // no state write may follow: a survivor could race it.
    if (context.held.length === 0) return PASS_DEADLINE_EXIT;
    return (await stopAtWallClock(context)) ?? PASS_DEADLINE_EXIT;
  }
  if (result.code === 5) return result.code;
  if (result.providerWall != null) {
    // A re-arm can verify the head again, without an uncounted retry loop
    // when the same account reports successive short windows.
    return await handleRepairProviderWall(
      result.providerWall,
      context,
      result.providerIdentity,
      "carried-backlog verification can be retried on re-arm",
    );
  }
  if (result.code === 0) return "continue";
  return (await stopAtWallClock(context)) ?? 1;
}

/**
 * The status invocation is uncounted when it carries a verification witness.
 * Refuse a malformed witness rather than admit an uncounted ordinary round.
 */
export async function verifyCarriedBacklog(
  context: DriveRoundContext,
  status: Record<string, unknown>,
): Promise<number | "continue" | null> {
  const raw = (status.work as Record<string, unknown> | undefined)
    ?.backlogVerification;
  if (raw == null) return null;
  const witness = admissibleWitness(context, status, raw);
  if (witness === null) {
    console.error("drive.ts: invalid carried-backlog verification witness");
    return 1;
  }
  if (context.dryRun) return await previewVerification(context, witness);
  if (!(await claimBacklogVerification(context.pr, witness.head))) {
    console.error(
      `drive.ts: carried backlog at ${witness.head} already had its verification pass; opening an ordinary round`,
    );
    context.backlogVerificationHeads.add(witness.head);
    return "continue";
  }
  const result = await runRepairPass(
    context.agent,
    context.held,
    "backlog-verify",
    witness.head,
    context.mailboxCheckpoint,
    { backlogKeys: witness.keys },
    () =>
      passDeadlineUnderCap(
        context.circuit,
        backlogVerificationTimeoutSeconds(),
      ),
    () => stopAtWallClock(context),
    rearmPass(context),
  );
  if (!result.dispatched) {
    await releaseBacklogVerification(context.pr, witness.head);
    return result.resumed ? "continue" : result.code;
  }
  if (!(await releaseInterruptedClaim(context.pr, witness.head, result)))
    return result.postPassMailboxExit ?? 1;
  context.backlogVerificationHeads.add(witness.head);
  return await afterVerification(context, result);
}
