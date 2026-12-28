// Scope: the one address of the Hub that another site sends a browser to with
// a query: the answer to a consent at Atlassian, which carries a code. The
// front passes on the three fields it knows and logs nothing of them.
export const JIRA_CALLBACK_PATH = "/sources/jira/callback";

/** The fields and the longest value of each. */
const FIELDS = [
  ["state", 64],
  ["code", 4_096],
  ["error", 64],
] as const;

/** The query for the Hub, or undefined when a field came twice or is too long.
 * Fields that Atlassian may add, such as a description, stay behind. */
export function callbackQuery(url: string): string | undefined {
  const at = url.indexOf("?");
  const asked = new URLSearchParams(at === -1 ? "" : url.slice(at));
  const passed = new URLSearchParams();
  for (const [name, longest] of FIELDS) {
    const [value, ...more] = asked.getAll(name);
    if (more.length > 0 || (value?.length ?? 0) > longest) return undefined;
    if (value) passed.set(name, value);
  }
  return passed.size > 0 ? `?${passed}` : undefined;
}
