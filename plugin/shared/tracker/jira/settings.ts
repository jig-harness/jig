/**
 * The Jira adapter's settings, `issue_tracker.jira` in `.config/jig.yaml`.
 *
 * The parser and its types are pure (`settings-pure.ts`); this module reads
 * `JIRA_ALLOWED_HOSTS` from the process environment for the harness and the
 * plugin, which are the only callers that own an environment.
 */

import { parseJiraSettingsIn, type JiraSettings } from "./settings-pure.ts";

export * from "./settings-pure.ts";

/** Validate `issue_tracker.jira`, reading `JIRA_ALLOWED_HOSTS` from the environment. */
export function parseJiraSettings(raw: unknown): JiraSettings {
  return parseJiraSettingsIn(raw, process.env);
}
