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

const HEADER = { github: "x-github-event", linear: "linear-event" } as const;

/** The kind the route's own sender names; another sender's header is not
 * read. */
export function webhookEventOf(
  headers: Headers,
  source: keyof typeof HEADER | "unknown",
): string {
  const event = source === "unknown" ? null : headers.get(HEADER[source]);
  if (event === null) return "unknown";
  return KNOWN.has(event) ? event : "other";
}
