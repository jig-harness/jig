// Scope: the hosts Slack's incoming webhooks and interaction `response_url`s use.
// `URL` lower-cases a hostname and keeps a trailing dot, so an exact match is enough.
export const SLACK_HOOK_HOSTS: ReadonlySet<string> = new Set([
  "hooks.slack.com",
  "hooks.slack-gov.com",
]);

/** Accepted only with the explicit opt-in of a local fake-Slack test. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "::1",
  "[::1]",
  "localhost",
]);
