/** Forge comments read for a review summary and for its write admission. */
import { isReviewerLogin } from "../../../../../../plugin/shared/drive/overlay.ts";
import { ghCall } from "../../../../../../plugin/shared/drive/proc.ts";
import { outcomeOf } from "../../../../../../plugin/shared/review-summary/answer-markers.ts";
import { JigError } from "../../../../../../plugin/shared/errors.ts";
import { isRecord, valueAt } from "../../../../../../plugin/shared/guards.ts";
import { normalizeLogin } from "../../../../../../plugin/shared/drive/severity-formats.ts";
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import type { CompactSummaryReport } from "../../../shared/summary-compact.ts";
import {
  repositoryAuthorTrust,
  verifyGitHubComments,
  type VerifiedAuthor,
} from "../../../shared/trusted-authors.ts";
import { type PagedRead, slurpPages } from "./paged-read.ts";
import { isPersonsWord } from "./program-comments.ts";
import {
  editedByAnother,
  findingWords,
  type FindingWords,
} from "./state/decline-ruling.ts";
import { resolveLogin } from "../../../shared/drive/forge-login.ts";

export interface IssueComment extends VerifiedAuthor {
  id: number;
  node_id?: string;
  body: string;
  user: { login: string; type?: string };
  author_association: string;
  created_at?: string;
  updated_at?: string;
  html_url?: string;
}

/**
 * Every outbound call is bounded. `drive-status.ts`'s poll `--timeout` only
 * measures BETWEEN calls, so an accepted-but-never-completed connection here
 * would hang the unattended driver past every deadline it advertises.
 *
 * The call goes through `shared/drive/proc.ts` like every other `gh` call, so there is
 * one deadline implementation, and the raw-gh sweep covers this file too.
 */
export async function ghText(
  args: string[],
  answer = ghCall(args),
): Promise<string> {
  const r = await answer;
  if (r.code !== 0) {
    throw new Error(
      `gh ${args.join(" ")} failed: ${
        r.stderr.trim() ||
        (r.timedOut
          ? "killed by the GH_CALL_TIMEOUT deadline"
          : `exit ${r.code}`)
      }`,
    );
  }
  return r.stdout;
}

/** Every page of `path` (`gh api --paginate --slurp`), read as `read` says. */
export function slurpSummaryComments(
  path: string,
  read: PagedRead,
): Promise<string> {
  const args = ["api", "--paginate", "--slurp", path];
  return ghText(args, slurpPages(path, read));
}

/** A report observes comments; checking a marker before posting a reply guards the post. */
export async function issueCommentsFor(
  repo: string,
  prNumber: number,
  read: PagedRead,
  declineEvidence = false,
): Promise<IssueComment[]> {
  const comments: IssueComment[] = JSON.parse(
    await slurpSummaryComments(
      `repos/${repo}/issues/${prNumber}/comments?per_page=100`,
      declineEvidence ? "guarding" : read,
    ),
  ).flat();
  const possibleAnswer = (c: IssueComment) =>
    !isReviewerLogin(c.user?.login ?? "") && outcomeOf(c.body ?? "") !== null;
  if (!comments.some(possibleAnswer)) return comments;
  return verifyGitHubComments(
    comments,
    repositoryAuthorTrust(repo),
    possibleAnswer,
    await resolveLogin(10),
  );
}

/** When a reviewer's text was last written, and whether another login edited it. */
interface TextEvidence {
  since: number;
  edited: boolean;
}

const unproved = (why: string) =>
  new JigError("summary-evidence-incomplete", why);
const incomplete = () =>
  unproved("the edit evidence of the review summary is incomplete");

/** One GraphQL answer's data; a partial one, or none, stops the check. */
async function graphql(args: string[]): Promise<unknown> {
  const read: unknown = JSON.parse(await ghText(["api", "graphql", ...args]));
  if (!isRecord(read) || read.errors !== undefined || !isRecord(read.data))
    throw incomplete();
  return read.data;
}

const WORDS = "author { login __typename } body lastEditedAt editor { login }";

function wordsOf(raw: unknown): FindingWords {
  const words = findingWords(raw);
  if (words === null) throw incomplete();
  return words;
}

/** Whether another login edited the sticky, whose node `id` the listing names. */
async function stickyEdited(id: string | undefined): Promise<boolean> {
  const query = `query($id:ID!) { node(id:$id) { ... on IssueComment { ${WORDS} } } }`;
  const data = await graphql(["-f", `query=${query}`, "-f", `id=${id ?? ""}`]);
  return editedByAnother(wordsOf(valueAt(data, "node")));
}

const REVIEWS = `query($owner:String!, $name:String!, $pr:Int!, $cursor:String) { repository(owner:$owner, name:$name) { pullRequest(number:$pr) { reviews(first:100, after:$cursor) { nodes { ${WORDS} submittedAt } pageInfo { hasNextPage endCursor } } } } }`;

/** Every review of the pull request, as the forge answers it. */
async function* reviewsOf(repo: string, pr: number): AsyncGenerator<unknown> {
  const [owner = "", name = ""] = repo.split("/");
  const args = [
    ...["-f", `query=${REVIEWS}`, "-f", `owner=${owner}`],
    ...["-f", `name=${name}`, "-F", `pr=${pr}`],
  ];
  let after: string[] = [];
  for (let page = 0; page < 20; page++) {
    const data = await graphql([...args, ...after]);
    const reviews = valueAt(data, "repository", "pullRequest", "reviews");
    const nodes = valueAt(reviews, "nodes");
    if (!Array.isArray(nodes)) throw incomplete();
    yield* nodes;
    if (valueAt(reviews, "pageInfo", "hasNextPage") === false) return;
    after = ["-f", `cursor=${valueAt(reviews, "pageInfo", "endCursor")}`];
  }
  throw unproved("the pull request has more reviews than were read");
}

/** One review body's evidence; `null` for an empty one, or a draft, which only its author sees. */
function bodyEvidence(
  review: unknown,
): (TextEvidence & { login: string }) | null {
  const words = wordsOf(review);
  const at = words.editedAt ?? valueAt(review, "submittedAt");
  if (words.body === "" || at === null) return null;
  const written = parseMs(String(at));
  return {
    login: normalizeLogin(words.login),
    since: Number.isNaN(written) ? Number.POSITIVE_INFINITY : written,
    edited: editedByAnother(words),
  };
}

/** The evidence of each reviewer's review bodies together, by login. */
async function reviewEvidence(
  repo: string,
  pr: number,
): Promise<Map<string, TextEvidence>> {
  const found = new Map<string, TextEvidence>();
  for await (const review of reviewsOf(repo, pr)) {
    const body = bodyEvidence(review);
    if (body === null) continue;
    const earlier = found.get(body.login) ?? body;
    found.set(body.login, {
      since: Math.max(body.since, earlier.since),
      edited: body.edited || earlier.edited,
    });
  }
  return found;
}

/**
 * What the decline check needs beside the report: when each source of a
 * finding was last written, or a person last wrote in the conversation, and
 * whether another login edited the source. Not `wanted`, the report alone.
 */
export async function withSummaryDeclineEvidence(
  report: CompactSummaryReport,
  comments: readonly IssueComment[],
  repo: string,
  wanted: boolean,
) {
  if (!wanted) return report;
  const sticky = comments.find((c) => c.id === report.stickyCommentId);
  const self = await resolveLogin(10);
  // A person's comment anywhere in the conversation can supply newer context.
  const words = comments.filter((c) => c !== sticky && isPersonsWord(c, self));
  const newest = (from: readonly IssueComment[]) =>
    Math.max(...from.map((c) => parseMs(c.updated_at ?? "")));
  const inReviews = report.findings.some(
    (f) => "source" in f && f.source === "review-body",
  );
  const reviews = inReviews ? await reviewEvidence(repo, report.pr) : [];
  return {
    ...report,
    declineSince: sticky === undefined ? null : newest([sticky, ...words]),
    declineEdited: sticky !== undefined && (await stickyEdited(sticky.node_id)),
    declineReviews: Object.fromEntries(
      [...reviews].map(([login, { since, edited }]) => [
        login,
        { since: Math.max(since, newest(words)), edited },
      ]),
    ),
    stickyUrl: sticky?.html_url,
    // Only what was said and when: a late reaction is no new word.
    declineContext: Bun.CryptoHasher.hash(
      "sha256",
      JSON.stringify(
        [sticky, ...words].map((c) => [c?.id, c?.body, c?.updated_at]),
      ),
      "hex",
    ),
  };
}
