import { EXIT_OF_CLASS } from "../../../../../../plugin/shared/outbound/failure.ts";

/**
 * The planner's own exit codes. The tracker's failure classes keep 5 to 12
 * (`do-item` SKILL.md, "Tracker operations"; 12 is local contention), so none of the planner's own
 * collides with them; a tracker failure passes through with its class.
 */
export const EXIT = {
  ok: 0,
  /** Any other failure. */
  error: 1,
  /** A malformed command line or plan.json. */
  usage: 2,
  /** The approval or the tracker no longer matches what was proposed; nothing further was written. */
  drift: 3,
  /** An apply stopped partway, or left residue: what was written and what is left are reported. */
  partial: 4,
  /** `lint` found a blocking (`error`-severity) finding. */
  blocking: 13,
  /** An apply's rows landed but the audit comment failed to post. */
  auditComment: 14,
  /** The tracker changed the rendered plan section on save so its read-back did not match what was written. */
  renderMismatch: 15,
} as const;

/** The tracker failure classes' exit codes (5 to 11, and 12 for local contention), passed through unchanged. */
const TRACKER_EXITS: readonly number[] = Object.values(EXIT_OF_CLASS);
export const isTrackerExit = (code: number): boolean =>
  TRACKER_EXITS.includes(code);

/** Input the caller got wrong: reported as usage, never as a failure. */
export class UsageError extends Error {}
