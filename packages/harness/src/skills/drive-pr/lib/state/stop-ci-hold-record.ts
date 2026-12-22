/**
 * What a stop event keeps of a CI hold it left on the pull request: why, and
 * the head and label transition its guarded release must name.
 *
 * The event holds these facts and never a command line. The release command is
 * built from them where it is shown (`releaseHoldCommand`), so a script path
 * is quoted whole by the installation that shows it, and a record another
 * writer made can put no shell text in it.
 */
import {
  isGitSha,
  shellQuote,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { driveScript, scriptCommand } from "../scripts.ts";
import type { CiHoldState, DriveState } from "./schema.ts";

/** Why a stop kept an active CI hold, and what its guarded release must name. */
export interface StopCiHold {
  reason: string;
  /** The pull request head the release expects. */
  head: string;
  /** The label transition the release expects; `null` when the drive never verified one. */
  transition: string | null;
}

/** The longest kept-hold reason a stop event keeps. */
export const STOP_CI_HOLD_REASON_MAX = 512;

/** A timeline event id: printable, unspaced, and safe inside a Markdown code span. */
const TRANSITION = /^[!-_a-~]{1,256}$/;

export function isStopCiHold(v: unknown): v is StopCiHold {
  return (
    isRecord(v) &&
    typeof v.reason === "string" &&
    v.reason.length > 0 &&
    v.reason.length <= STOP_CI_HOLD_REASON_MAX &&
    !/[\r\n]/.test(v.reason) &&
    typeof v.head === "string" &&
    isGitSha(v.head) &&
    (v.transition === null ||
      (typeof v.transition === "string" && TRANSITION.test(v.transition)))
  );
}

/** The kept-hold record with its reason on one line of the kept length and no other field; `undefined` when it is unusable. */
export function stopCiHoldOf(
  value: StopCiHold | null | undefined,
): StopCiHold | undefined {
  if (value === null || value === undefined) return undefined;
  const line = value.reason.replace(/\s+/g, " ").trim();
  const kept = {
    reason:
      line.length > STOP_CI_HOLD_REASON_MAX
        ? `${line.slice(0, STOP_CI_HOLD_REASON_MAX - 1)}…`
        : line,
    head: value.head,
    transition: value.transition,
  };
  return isStopCiHold(kept) ? kept : undefined;
}

/** The compare-and-set transition id carried by an active hold, when known. */
export function holdTransitionId(hold: CiHoldState): string | null {
  if (hold.phase === "held") return hold.eventId;
  if (hold.phase === "releasing") return hold.heldEventId;
  return null;
}

/** Best locally-known PR head for a release command when no live read is made. */
export function holdFallbackHead(
  hold: CiHoldState,
  state?: Pick<DriveState, "attemptsHead" | "lastCountedHead">,
): string {
  if (state !== undefined && isGitSha(state.attemptsHead))
    return state.attemptsHead;
  if (state !== undefined && isGitSha(state.lastCountedHead))
    return state.lastCountedHead;
  return hold.phase === "held" ? hold.addedAtHead : hold.head;
}

function releaseHoldArgs(
  pr: string,
  kept: Pick<StopCiHold, "head" | "transition">,
): string {
  const args = [
    "release",
    pr,
    "--expect-head",
    kept.head,
    ...(kept.transition === null
      ? []
      : ["--expect-transition", kept.transition]),
  ];
  return args.map(shellQuote).join(" ");
}

/** The single guarded command that releases a kept CI hold on this host. */
export function releaseHoldCommand(
  pr: string,
  kept: Pick<StopCiHold, "head" | "transition">,
  releaseScript: string = driveScript("ci-hold"),
): string {
  return `${scriptCommand(releaseScript)} ${releaseHoldArgs(pr, kept)}`;
}

/**
 * The standalone-harness launcher prefix documented by the plugin, using a
 * path-free placeholder (`PLUGIN_DIR`, with no angle brackets that ledger
 * Markdown escaping would rewrite to entities) so no host-local path enters
 * durable records.
 */
export const PUBLIC_STANDALONE_LAUNCHER =
  'bun --no-env-file --config="PLUGIN_DIR/runtime/bunfig.toml" "PLUGIN_DIR/runtime/standalone-harness.ts" --';

/** The path-free guarded release command for the `jig` CLI. */
export function publicReleaseHoldCommand(
  pr: string,
  kept: Pick<StopCiHold, "head" | "transition">,
): string {
  return `jig skill drive-pr ci-hold ${releaseHoldArgs(pr, kept)}`;
}

/**
 * Installation-independent guarded release instruction safe for durable
 * records and the pull request ledger: gives the `jig skill` command and the
 * plugin's standalone-launcher replacement when `jig` is not on `PATH`,
 * keeping host-local paths out of durable records.
 */
export function publicReleaseHoldInstruction(
  pr: string,
  kept: Pick<StopCiHold, "head" | "transition">,
): string {
  const command = publicReleaseHoldCommand(pr, kept);
  return `\`${command}\` (or replace \`jig\` with \`${PUBLIC_STANDALONE_LAUNCHER}\` and replace \`PLUGIN_DIR\` with the plugin directory)`;
}
