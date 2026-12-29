// Scope: one path, in a file of its own: the installer reads it in a clone in
// which nothing is generated, and the routes beside it need generated files.

/** Where Atlassian sends the browser after a consent, on this Hub's own
 * origin. Only the front brings it here. */
export const JIRA_CALLBACK_PATH = "/sources/jira/callback";
