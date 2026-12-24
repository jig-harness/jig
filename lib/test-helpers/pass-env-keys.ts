/**
 * Variables a drive, its pass or the agent harness really sets, written out
 * here rather than taken from the list the scrubber removes
 * (`PASS_ENV_PREFIXES` and `PASS_ENV_VARIABLES` in ../test-env.ts): a name
 * dropped from that list is still seeded and still looked for, so the test
 * that seeds it fails. The names include a representative of every family and
 * synthetic keys to verify that each family also covers keys it has never
 * seen.
 */
export const CARRIED_PASS_KEYS = [
  "CLAUDE_PID",
  "DRIVE_PR_SESSION",
  "DRIVE_PR_STATE_DIR",
  "DRIVE_PR_TARGET",
  "DRIVE_PR_WORKTREE",
  "DRIVE_PR_TEST_FUTURE",
  "JIG_DISPATCHED_FROM",
  "JIG_DRIVER_REPORT",
  "JIG_DRIVE_PASS_GUARD",
  "JIG_DRIVE_PASS_SHIM_DEPTH",
  "JIG_DRIVE_PASS_SHIM_DIR",
  "JIG_DRIVE_PASS_TOKEN",
  "JIG_DRIVE_PASS_TEST_FUTURE",
  "JIG_LAUNCH",
  "JIG_OUTBOUND_CALLER",
  "JIG_SESSION_ID",
  "JIG_TARGETED_CHECKS",
  "JIG_TURN_BUDGET",
  "JIG_TURN_BUDGET_MARGIN",
  "JIG_TURN_BUDGET_REFIRE",
  "JIG_TURN_BUDGET_TEST_FUTURE",
] as const;
