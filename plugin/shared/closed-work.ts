/**
 * How long closed work stays in view, one period for two readers: the hub
 * keeps a closed pull request's facts this long after it closed
 * (`hub/core/trimming.ts`), and every dispatcher, with a hub or without,
 * looks back this far for merges that want a follow-up
 * (`dispatch/lib/followup-window.ts`). One constant, so the hub's copy of
 * the recent merges always covers the window a host asks it for.
 */

/** Seven days, in milliseconds. */
export const CLOSED_WORK_MS = 7 * 24 * 60 * 60 * 1000;
