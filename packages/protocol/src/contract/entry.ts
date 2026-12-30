// Scope: the hosted hub contract as a reader uses it: the generated types,
// and the compiled validators and type guards, all from src/contract.
export * from "../../generated/contract/index.ts";
export {
  accountWallReason,
  accountWallsFor,
  unplacedReason,
} from "./decline-evidence.ts";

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

/** HTTP clients opt in before receiving the optional Work timing fields. */
export const WORK_TIMING_ACCEPT =
  'application/json; profile="urn:jig:work-timing"';
/** Browser clients opt in before receiving optional Work timing and repo icons. */
export const VIEWER_ICONS_ACCEPT =
  'application/json; profile="urn:jig:work-timing urn:jig:repo-icons"';
