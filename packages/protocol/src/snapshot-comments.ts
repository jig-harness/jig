// Scope: how many comments of a tracker item a worker's snapshot holds, in one
// place so that the host that cuts them off and the harness that compares two
// snapshots agree on when the oldest may be missing.

/** The most that the schema of a snapshot takes. */
export const MAX_SNAPSHOT_COMMENTS = 50;

/** The latest ones that a follow-up's snapshot holds of a GitHub issue. The
 * place that is left is for what an earlier follow-up filed. */
export const FOLLOWUP_COMMENTS = MAX_SNAPSHOT_COMMENTS - 1;
