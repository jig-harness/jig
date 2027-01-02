// Scope: what a dispatcher and its Hub say to each other about the claim of a
// Jira issue. The dispatcher asks what the Hub knows of the markers it found,
// and tells it what shows that another server serves the project. Both messages
// name the claimed issue by its lease, so the site, the project and the issue
// come from the work the Hub gave out and from nothing that Jira says. The
// frozen contract does not have them: a Hub that does not know one refuses it,
// and the claim then ends without an agent.
import {
  closed,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  oneOf,
  type ReadShape,
  safeInt,
  bool,
  text,
} from "./rolling-upgrade/shape.ts";

export const JIRA_FACTS_PATH = "/v1/jira-claim/facts";
export const JIRA_STOP_PATH = "/v1/jira-claim/stop";
/** The most lease IDs one question names. */
export const MAX_ASKED_LEASES = 100;
/** The most evidence that the Hub keeps for one project. */
export const MAX_SETTLED = 50;

const id = text(IDENTIFIER_PATTERN);
/** Whether this can be the ID of a lease. A marker can hold any text. */
export const isLeaseId = (value: string): boolean => id(value, "leaseId").ok;

/** As Jira writes the ID of a comment or of a history entry. */
const JIRA_ID = /^[1-9]\d{0,18}$/;

const EVIDENCE = closed({
  /** A claim marker of another server, by its comment, or a change by the
   * Hub's own account that no write in the ledger explains, by its entry in
   * the issue's history. */
  reason: oneOf(["foreign-marker", "unexplained-change"]),
  /** The ID of that comment or entry. */
  id: text(JIRA_ID),
  /** By Jira's clock. For a comment, the later of its creation and its last
   * edit. */
  atMs: safeInt(1),
});
export type JiraEvidence = ReadShape<typeof EVIDENCE>;

const HELD = { workId: id, attempt: safeInt(1), leaseId: id };

export const JIRA_FACTS_REQUEST_SHAPE = closed({
  kind: literal("jira-claim.facts"),
  v: literal(1),
  id,
  payload: closed({ ...HELD, leaseIds: listOf(id, 0, MAX_ASKED_LEASES) }),
});
export const JIRA_FACTS_REPLY_SHAPE = closed({
  kind: literal("jira-claim.facts"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed({
    /** Evidence from before this time is no news: the operator has confirmed
     * the project since. It may be earlier than the confirmation, never later. */
    confirmedAtMs: safeInt(0),
    /** Evidence that is not older, and that the operator confirmed too. */
    settled: listOf(EVIDENCE, 0, MAX_SETTLED),
    /** Those of the asked lease IDs that this Hub gave out. */
    knownLeaseIds: listOf(id, 0, MAX_ASKED_LEASES),
    /** Whether the project is stopped now, by this claim's evidence or any. */
    stopped: bool,
  }),
});
export const JIRA_STOP_REQUEST_SHAPE = closed({
  kind: literal("jira-claim.stop"),
  v: literal(1),
  id,
  payload: closed({ ...HELD, evidence: EVIDENCE }),
});
export const JIRA_STOP_REPLY_SHAPE = closed({
  kind: literal("jira-claim.stop"),
  v: literal(1),
  id,
  replyTo: id,
  /** Whether the project is stopped now. Evidence that the operator has
   * confirmed stops nothing. */
  payload: closed({ stopped: bool }),
});

export type JiraFactsRequest = ReadShape<typeof JIRA_FACTS_REQUEST_SHAPE>;
export type JiraFactsReply = ReadShape<typeof JIRA_FACTS_REPLY_SHAPE>;
export type JiraStopRequest = ReadShape<typeof JIRA_STOP_REQUEST_SHAPE>;
export type JiraStopReply = ReadShape<typeof JIRA_STOP_REPLY_SHAPE>;

export const isJiraFactsRequest = (value: unknown): value is JiraFactsRequest =>
  JIRA_FACTS_REQUEST_SHAPE(value, "jira-claim.facts").ok;
export const isJiraFactsReply = (value: unknown): value is JiraFactsReply =>
  JIRA_FACTS_REPLY_SHAPE(value, "jira-claim.facts").ok;
export const isJiraStopRequest = (value: unknown): value is JiraStopRequest =>
  JIRA_STOP_REQUEST_SHAPE(value, "jira-claim.stop").ok;
export const isJiraStopReply = (value: unknown): value is JiraStopReply =>
  JIRA_STOP_REPLY_SHAPE(value, "jira-claim.stop").ok;
