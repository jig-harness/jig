// Scope: the stand-in app's display text. Editing it changes only the app's
// artifact: the check that an app-only edit leaves the harness unchanged
// edits this file.
export function heading(messages: number): string {
  return `Dashboard (${messages} message kinds)`;
}
