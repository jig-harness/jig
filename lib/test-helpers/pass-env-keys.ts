/**
 * Variables a drive or its pass really sets, written out here rather than
 * taken from the list the scrubber removes (`PASS_ENV_PREFIXES` and
 * `PASS_ENV_VARIABLES` in ../test-env.ts): a name dropped from that list is
 * still seeded and still looked for, so the test that seeds it fails. The
 * names are representative of each family, not a census of it;
 * test-env.test.ts checks that every entry of the scrubber's list has one.
 */
export const CARRIED_PASS_KEYS = [
  "DRIVE_PR_SESSION",
  "DRIVE_PR_STATE_DIR",
  "DRIVE_PR_TARGET",
  "DRIVE_PR_WORKTREE",
  "JIG_DISPATCHED_FROM",
  "JIG_DRIVE_PASS_GUARD",
  "JIG_DRIVE_PASS_SHIM_DEPTH",
  "JIG_DRIVE_PASS_SHIM_DIR",
  "JIG_DRIVE_PASS_TOKEN",
  "JIG_LAUNCH",
  "JIG_OUTBOUND_CALLER",
  "JIG_TARGETED_CHECKS",
  "JIG_TURN_BUDGET",
  "JIG_TURN_BUDGET_MARGIN",
  "JIG_TURN_BUDGET_REFIRE",
] as const;
