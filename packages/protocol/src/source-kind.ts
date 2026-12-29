// Scope: which kind of tracker a source instance ID names, for every package
// that tells sources apart. The ID says it itself, so work IDs, stored keys and
// wire messages need no field beside it.

/** GitHub's instance ID. */
export const GITHUB_INSTANCE = "github.com";

/** `github`, `linear`, the kind another source's ID starts with, or `unknown`. */
export type SourceKind = "github" | "linear" | "unknown" | (string & {});

const NAMED = /^([a-z][a-z0-9]*)\.[A-Za-z0-9._-]+$/;
const BARE = /^[A-Za-z0-9_-]+$/;
/** Kinds whose instances have a form of their own, so no prefix names them. */
const OWN_FORM = new Set(["github", "linear", "unknown"]);

/** GitHub is `github.com`, and a Linear organization is its bare ID. Every other
 * source writes its kind first: `<kind>.<instance>`. */
export function sourceKindOf(instanceId: string): SourceKind {
  if (instanceId === GITHUB_INSTANCE) return "github";
  if (BARE.test(instanceId)) return "linear";
  const kind = NAMED.exec(instanceId)?.[1];
  return kind === undefined || OWN_FORM.has(kind) ? "unknown" : kind;
}

/** The names under which a Jira pickup moves the status a second time and
 * comments its pull request's link. The Hub admits one write of each name per
 * attempt, and the claim has used `state-transition` and `comment`. These two
 * are free, because no Jira write parks an issue or lists operator steps. */
export const JIRA_PUBLICATION = {
  status: "park-issue",
  link: "operator-comment",
} as const;

/** The kind of the source an `issue:` work ID names; undefined for other work. */
export function issueSourceKind(workId: string): SourceKind | undefined {
  const [kind, instanceId = ""] = workId.split(":", 2);
  return kind === "issue" ? sourceKindOf(instanceId) : undefined;
}
