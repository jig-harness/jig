// Scope: opt-in headers and named sign-in capabilities by which machines ask
// the hub for declared additions. Lives apart from `entry.ts` so protocol tools
// can read it without depending on `generated/`.

/** The browser and hub use this header to agree on the active dashboard feed. */
export const ACTIVE_WORK_HEADER = "x-jig-active-work";
/** Work rows can carry a parent from a different repository. */
export const WORK_PARENT_REF_HEADER = "x-jig-work-parent-ref";
/** Work rows can name a weighted priority lane that holds a pickup. */
export const PAUSED_LANE_HEADER = "x-jig-paused-lane";
/** Work rows can link what a follow-up wrote to the tracker. */
export const FOLLOWUP_WRITES_HEADER = "x-jig-followup-writes";

/** Work rows can say that a pull request was opened outside the Hub, and since
 * when one is ready to merge. */
export const PULL_STANDING_HEADER = "x-jig-pull-standing";

/** Token replies can say that a token is for an agent, and what it may do with
 * topics. An older viewer's closed schema refuses a list that says so. */
export const TOKEN_AGENT_HEADER = "x-jig-token-agent";

/** Viewers opt in to receive per-owner `reviewLogins` in `viewer.hello`. */
export const REVIEW_LOGINS_HEADER = "x-jig-review-logins";

/**
 * Named sign-in capabilities that a machine announces in `host.hello` to opt in
 * to declared additions in hub-to-machine messages. Authors add a capability
 * here when gating a new hub-to-machine field, value, or variant on it.
 */
export const SIGN_IN_CAPABILITIES: readonly string[] = [];

/** HTTP clients opt in before receiving the optional Work timing fields. */
export const WORK_TIMING_ACCEPT =
  'application/json; profile="urn:jig:work-timing"';
/** Browser clients opt in before receiving optional Work timing and repo icons. */
export const VIEWER_ICONS_ACCEPT =
  'application/json; profile="urn:jig:work-timing urn:jig:repo-icons"';
