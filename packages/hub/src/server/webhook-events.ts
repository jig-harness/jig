// Scope: the event kinds a webhook's unsigned event header may be reported
// as. The header is not signed, so only a known kind is kept; any other value
// is `other`, and a missing header is `unknown`. A caller's text never reaches
// a log line or Health.

const KNOWN = new Set([
  // GitHub
  "check_run",
  "check_suite",
  "issue_comment",
  "issues",
  "label",
  "ping",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_review_thread",
  "push",
  "repository",
  "status",
  "sub_issues",
  "installation",
  "installation_repositories",
  "workflow_job",
  "workflow_run",
  // Linear
  "Attachment",
  "Comment",
  "Cycle",
  "Issue",
  "IssueLabel",
  "Project",
  "ProjectUpdate",
  "Reaction",
]);

/** The kinds of source with a webhook route, `/webhooks/<kind>`, and the header
 * in which each names the event. */
const EVENT_HEADER = {
  github: "x-github-event",
  linear: "linear-event",
} as const;

export type WebhookSource = keyof typeof EVENT_HEADER;

export const WEBHOOK_SOURCES = Object.keys(
  EVENT_HEADER,
) as readonly WebhookSource[];

/** The kind whose route a path is. */
export const webhookSourceOf = (path: string): WebhookSource | "unknown" =>
  WEBHOOK_SOURCES.find((source) => path === `/webhooks/${source}`) ?? "unknown";

/** The kind the route's own sender names; another sender's header is not
 * read. */
export function webhookEventOf(
  headers: Headers,
  source: WebhookSource | "unknown",
): string {
  const event = source === "unknown" ? null : headers.get(EVENT_HEADER[source]);
  if (event === null) return "unknown";
  return KNOWN.has(event) ? event : "other";
}
