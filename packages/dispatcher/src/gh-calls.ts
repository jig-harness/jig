// Scope: every `gh` argument vector the hosted Hub's dispatcher can build.
// The host's `gh` may be a credential wrapper that admits only the shapes
// listed here (packages/hub/README.md § A credential wrapper for the host's
// gh), so a call site builds its argv through `ghCall` and never spells one
// out. The publisher's GitHub API client uses `fetch`, so it builds no `gh`
// argument vector; a shape added for it belongs here too.
import {
  COMMENT_AUTHOR,
  REVIEW_AUTHOR,
  THREAD_COMMENT_AUTHOR,
} from "@jig/protocol/author-trust";

const OF_PULL =
  "pullRequest { number state labels(first: 64) { nodes { name } pageInfo { hasNextPage } } repository { nameWithOwner } }";
const TEXT = "body createdAt";

/** The one GraphQL document the host sends: a round's review threads, reviews
 * and summary comments by their node ids. The wrapper admits this document and no other. */
export const ROUND_THREADS_QUERY = `query JigRound($ids: [ID!]!) { nodes(ids: $ids) { id
  ... on PullRequestReviewThread { ${OF_PULL} path line comments(first: 100) { nodes { ${THREAD_COMMENT_AUTHOR} ${TEXT} } } }
  ... on PullRequestReview { ${OF_PULL} ${REVIEW_AUTHOR} ${TEXT} }
  ... on IssueComment { ${OF_PULL} ${COMMENT_AUTHOR} ${TEXT} } } }`;

export const GH_CALLS = {
  /** An issue as the dispatcher sees it for a pickup or a takeover. */
  issueRead: ["api", "--method", "GET", "repos/<repo>/issues/<item>"],
  /** An issue's organization fields, for runner tier selection. */
  issueFieldsRead: [
    "api",
    "--method",
    "GET",
    "repos/<repo>/issues/<item>/issue-field-values?per_page=100",
  ],
  /** The merged pull request a follow-up starts from. Carries `--include`
   * because the host reads the rate-limit headers of its answer. */
  followupPullRead: [
    "api",
    "--include",
    "--method",
    "GET",
    "repos/<repo>/pulls/<pr>",
  ],
  /** An issue a follow-up starts from, read with the answer's headers. */
  followupIssueRead: [
    "api",
    "--include",
    "--method",
    "GET",
    "repos/<repo>/issues/<item>",
  ],
  /** A page of an issue's comments, read with the answer's headers. */
  followupCommentsRead: [
    "api",
    "--include",
    "--method",
    "GET",
    "repos/<repo>/issues/<item>/comments?per_page=<perPage>&page=<page>",
  ],
  /** Issues a merge created since it landed, followed by their marker. */
  followupFiledIssuesRead: [
    "api",
    "--include",
    "--method",
    "GET",
    "repos/<repo>/issues?state=all&sort=created&direction=desc&per_page=100&since=<since>",
  ],
  /** A pull request's state, read before a repair round that fetches no
   * review threads. */
  roundPullRead: ["api", "--method", "GET", "repos/<repo>/pulls/<pr>"],
  /** The review threads of a round, by their node ids. */
  roundThreadsRead: [
    "api",
    "graphql",
    "-f",
    `query=${ROUND_THREADS_QUERY}`,
    "-f",
    "ids[]=<thread>",
  ],
  /** A failed job's log, with color escapes asked for. */
  roundJobLogWithEscape: [
    "api",
    "--allow-escape-sequences",
    "repos/<repo>/actions/jobs/<job>/logs",
  ],
  /** A failed job's log, for a `gh` too old to take the escape flag. */
  roundJobLog: ["api", "repos/<repo>/actions/jobs/<job>/logs"],
  /** Every page of a run attempt's jobs. */
  roundAttemptJobsPaged: [
    "api",
    "--paginate",
    "--slurp",
    "repos/<repo>/actions/runs/<run>/attempts/<attempt>/jobs?per_page=100",
  ],
  /** The first page of a run attempt's jobs, when paging is unavailable. */
  roundAttemptJobsFirstPage: [
    "api",
    "repos/<repo>/actions/runs/<run>/attempts/<attempt>/jobs?per_page=100",
  ],
  /** A job, for its failed steps and the attempt it belongs to. */
  roundJobRead: ["api", "repos/<repo>/actions/jobs/<job>"],
  /** A check run's output, for a check that is not a GitHub Actions job. */
  roundCheckRunRead: ["api", "repos/<repo>/check-runs/<check>"],
} as const satisfies Record<string, readonly string[]>;

export type GhCallName = keyof typeof GH_CALLS;

declare const BUILT_BY_GH_CALL: unique symbol;

/** A `gh` argument vector `ghCall` built from the table above. Only this
 * module makes one, so the host's `runGh` cannot be handed a vector spelled
 * out at a call site. */
export type GhArgs = readonly string[] & { readonly [BUILT_BY_GH_CALL]: true };

/** One placeholder's value, or several when the placeholder names a repeated
 * flag pair such as GraphQL's `-f ids[]=<thread>`. */
export type GhCallValues = Readonly<Record<string, string | readonly string[]>>;

/** A `gh` call the caller did not describe fully. */
class GhCallValuesError extends Error {}

const PLACEHOLDER = /<([a-zA-Z][a-zA-Z0-9]*)>/g;

/** The placeholder names a template uses, in order of first appearance. */
export function placeholdersOf(template: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  for (const part of template)
    for (const match of part.matchAll(PLACEHOLDER))
      if (match[1] !== undefined) seen.add(match[1]);
  return [...seen];
}

function fill(
  part: string,
  values: GhCallValues,
  name: GhCallName | string,
): string {
  return part.replace(PLACEHOLDER, (whole, key: string) => {
    const value = values[key];
    if (typeof value !== "string" || value === "")
      throw new GhCallValuesError(`${name}: no value for ${whole}`);
    if (value.includes("\0"))
      throw new GhCallValuesError(`${name}: ${whole} holds a NUL byte`);
    return value;
  });
}

const arrayKeyOf = (part: string, values: GhCallValues): string | undefined =>
  placeholdersOf([part]).find((key) => Array.isArray(values[key]));

function repeatedPair(
  flag: string,
  part: string,
  key: string,
  values: GhCallValues,
  name: string,
): string[] {
  const list = values[key];
  if (!Array.isArray(list) || list.length === 0)
    throw new GhCallValuesError(`${name}: <${key}> needs one or more values`);
  return list.flatMap((one) => [
    flag,
    fill(part, { ...values, [key]: one }, name),
  ]);
}

function nextTokens(
  template: readonly string[],
  at: number,
  values: GhCallValues,
  name: string,
): { tokens: string[]; next: number } {
  const part = template[at] ?? "";
  const next = template[at + 1];
  if (part.startsWith("-") && next !== undefined) {
    const key = arrayKeyOf(next, values);
    if (key !== undefined)
      return {
        tokens: repeatedPair(part, next, key, values, name),
        next: at + 2,
      };
  }
  const key = arrayKeyOf(part, values);
  if (key !== undefined)
    throw new GhCallValuesError(
      `${name}: <${key}> must follow a flag that takes a value`,
    );
  return { tokens: [fill(part, values, name)], next: at + 1 };
}

/** Render one template with `values`; an array value repeats the flag pair it
 * belongs to, as `ids[]=<thread>` does for a GraphQL request. */
export function renderGhCall(
  template: readonly string[],
  values: GhCallValues,
  name: string = "gh call",
): string[] {
  const rendered: string[] = [];
  for (let at = 0; at < template.length; ) {
    const { tokens, next } = nextTokens(template, at, values, name);
    rendered.push(...tokens);
    at = next;
  }
  return rendered;
}

/** The `gh` arguments of `name` with its placeholders filled. */
export function ghCall(name: GhCallName, values: GhCallValues): GhArgs {
  return renderGhCall(
    GH_CALLS[name],
    values,
    name,
  ) as readonly string[] as GhArgs;
}
