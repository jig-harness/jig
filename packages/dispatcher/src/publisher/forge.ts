// Scope: how the publisher asks GitHub's REST API, and three of its requests:
// which repository this is, whether a branch has a pull request, and opening
// one as a draft. A redirect is never followed, so a renamed repository is refused.
// A refusal for a rate limit applied nothing, and throws `GitHubRateLimited`.
import { withoutHubMark } from "@jig/protocol/hub-mark";
import {
  type AuthoredComment,
  claimsFollowup,
  type EarlierLine,
  earlierLineOf,
  vouchedComments,
} from "@jig/protocol/earlier-line";
import {
  GitHubRateLimited,
  gitHubRateLimit,
  person,
  PublicationProblem,
  Unanswered,
} from "./problem.ts";
import { rememberOAuthScopes } from "./workflow-right.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";

const ANSWER_BYTES = 4 << 20;
const DEADLINE_MS = 20_000;
const COMMENTS = 100;
/** The Hub judges no pull request with more comments than these pages hold. */
const COMMENT_PAGES = 20;

type Json = Readonly<Record<string, unknown>>;

export const object = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

export interface PullRequest {
  readonly title: string;
  readonly body: string;
  readonly branch: string;
  readonly baseBranch: string;
}

/** A pull request as GitHub shows it, for the hub to compare. */
export interface ShownPull {
  readonly number: number;
  readonly pullRequest: {
    readonly repo: string;
    readonly baseBranch: string;
    readonly headBranch: string;
    readonly headCommitSha: string;
  };
}

export type Opened =
  | { readonly kind: "open"; readonly shown: ShownPull }
  | { readonly kind: "refused"; readonly status: number };

function shownPull(value: unknown): ShownPull | undefined {
  const { number, head, base } = object(value);
  const { ref: headBranch, sha: headCommitSha, repo } = object(head);
  const { full_name: name } = object(repo);
  const { ref: baseBranch } = object(base);
  return typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0 &&
    typeof name === "string" &&
    typeof baseBranch === "string" &&
    typeof headBranch === "string" &&
    typeof headCommitSha === "string"
    ? {
        number,
        pullRequest: {
          repo: name.toLowerCase(),
          baseBranch,
          headBranch,
          headCommitSha,
        },
      }
    : undefined;
}

/** The text of an answer, which is at most `ANSWER_BYTES` long. Throws when
 * GitHub refused the request for a rate limit. */
async function answerText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > ANSWER_BYTES) throw new Unanswered("The answer is too large");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  const { status, headers } = response;
  const limited = gitHubRateLimit(status, headers, text, currentMs);
  if (limited) throw limited;
  return text;
}

/** GitHub's REST API for one repository. */
export function githubApi(api: string, repo: string, token: () => string) {
  async function ask(
    path: string,
    body?: object,
    method = body ? "POST" : "GET",
    signal?: AbortSignal,
  ): Promise<Answer> {
    // A token that cannot be read is the owner's to mend, not a lost answer.
    const rawToken = token();
    const bearer = `Bearer ${rawToken}`;
    try {
      const response = await fetch(`${api}/repos/${repo}${path}`, {
        method,
        keepalive: method.toUpperCase() === "GET",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: bearer,
          "User-Agent": "jig-dispatcher",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "manual",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(DEADLINE_MS)])
          : AbortSignal.timeout(DEADLINE_MS),
      });
      rememberOAuthScopes(rawToken, response.headers.get("x-oauth-scopes"));
      const text = await answerText(response);
      return {
        status: response.status,
        body:
          response.status < 300 && response.status !== 204
            ? JSON.parse(text)
            : undefined,
      };
    } catch (error) {
      if (error instanceof GitHubRateLimited) throw error;
      throw new Unanswered("GitHub did not answer");
    }
  }

  /** A refused read changed nothing. GitHub refuses some for a rate limit, and
   * the owner can mend a token, so every one is asked again. */
  function readable({ status, body }: Answer): unknown {
    if (status === 200) return body;
    throw new Unanswered(
      status === 429 || status >= 500
        ? `GitHub answered ${status}`
        : `GitHub does not show ${repo} to this host's token (status ${status})`,
    );
  }

  return { ask, readable };
}

export function githubForge(api: string, repo: string, token: () => string) {
  const { ask, readable } = githubApi(api, repo, token);

  function matches(shown: ShownPull, branch: string, baseBranch: string) {
    const { pullRequest } = shown;
    return (
      pullRequest.headBranch === branch &&
      pullRequest.baseBranch === baseBranch &&
      pullRequest.repo === repo
    );
  }

  async function find(
    { branch, baseBranch, body, title }: PullRequest,
    mark?: string,
  ) {
    const query = new URLSearchParams({
      state: "all",
      head: `${repo.split("/")[0]}:${branch}`,
      base: baseBranch,
      per_page: "100",
    });
    const pulls = readable(await ask(`/pulls?${query}`));
    if (!Array.isArray(pulls)) throw new Unanswered("GitHub sent no list");
    return pulls
      .filter(
        (pull) =>
          !mark ||
          (object(pull).title === title &&
            withoutHubMark(String(object(pull).body)) === `${body}\n\n${mark}`),
      )
      .map(shownPull)
      .find((shown) => shown && matches(shown, branch, baseBranch));
  }

  /** A permission that cannot be read never counts as one. Where it could still
   * decide, this throws, and the host asks again later. */
  async function provenLine(
    comments: readonly AuthoredComment[],
    forFollowup: boolean,
    signal: AbortSignal,
  ): Promise<EarlierLine> {
    let failure: Unanswered = new Unanswered(
      "GitHub did not say who can write",
    );
    const judged = await vouchedComments(
      comments,
      (body) => forFollowup && claimsFollowup(body),
      async (login) => {
        // Every further question would meet the same limit.
        if (failure instanceof GitHubRateLimited) return undefined;
        const path = `/collaborators/${encodeURIComponent(login)}/permission`;
        try {
          return readable(await ask(path, undefined, "GET", signal));
        } catch (error) {
          if (!(error instanceof Unanswered)) throw error;
          failure = error;
          return undefined;
        }
      },
    );
    const line = earlierLineOf(judged.comments);
    if (judged.isUnread && line.followupUnproven) throw failure;
    return line;
  }

  async function create(pull: PullRequest): Promise<Opened> {
    const { status, body } = await ask("/pulls", {
      title: pull.title,
      body: pull.body,
      head: pull.branch,
      base: pull.baseBranch,
      draft: true,
      maintainer_can_modify: false,
    });
    const shown = status === 201 ? shownPull(body) : undefined;
    if (shown && matches(shown, pull.branch, pull.baseBranch))
      return { kind: "open", shown };
    if (status >= 400 && status < 500 && status !== 408)
      return { kind: "refused", status };
    throw new Unanswered(`GitHub answered ${status} to the pull request`);
  }

  return {
    /** The branch a pull request of this repository goes to. */
    async defaultBranch(signal?: AbortSignal): Promise<string> {
      const found = object(readable(await ask("", undefined, "GET", signal)));
      const { full_name: name, default_branch: branch } = found;
      if (typeof name !== "string" || typeof branch !== "string" || !branch)
        throw new Unanswered("GitHub did not describe the repository");
      if (name.toLowerCase() !== repo)
        throw person(
          "forge-repo-mismatch",
          `GitHub answers for another repository than ${repo}`,
        );
      return branch;
    },

    /** Recheck a repair's pull before preparing any writes. */
    async requireBase(prNumber: number, branch: string, baseBranch: string) {
      const shown = shownPull(readable(await ask(`/pulls/${prNumber}`)));
      if (
        !shown ||
        shown.number !== prNumber ||
        !matches(shown, branch, baseBranch)
      )
        throw person("pull-branches-changed");
    },

    /** The pull request of this branch, whatever its state. */
    find,
    create,

    /** What the earlier dispatcher line has recorded on a pull request by now.
     * All requests together get the time of one. Only `forFollowup` asks who
     * may say that the follow-up is made: without it, nobody counts. */
    async earlierLine(
      prNumber: number,
      forFollowup = false,
    ): Promise<EarlierLine> {
      const comments: AuthoredComment[] = [];
      const signal = AbortSignal.timeout(DEADLINE_MS);
      for (let page = 1; page <= COMMENT_PAGES; page += 1) {
        const path = `/issues/${prNumber}/comments?per_page=${COMMENTS}&page=${page}`;
        const shown = readable(await ask(path, undefined, "GET", signal));
        if (!Array.isArray(shown)) throw new Unanswered("GitHub sent no list");
        comments.push(
          ...shown.map(object).map(({ body, created_at, user }) => {
            const { type: kind, id, login } = object(user);
            return {
              body: String(body ?? ""),
              createdAt: String(created_at ?? ""),
              author: { kind, id, login },
            };
          }),
        );
        if (shown.length < COMMENTS)
          return await provenLine(comments, forFollowup, signal);
      }
      throw new Unanswered(`#${prNumber} has too many comments to read`);
    },

    async roundComparison(prNumber: number, signal?: AbortSignal) {
      const { state, base, head, labels } = object(
        readable(await ask(`/pulls/${prNumber}`, undefined, "GET", signal)),
      );
      const { ref: baseBranch, sha: baseSha } = object(base);
      const { ref: branch, sha: headSha, repo: source } = object(head);
      if (
        state !== "open" ||
        object(source).full_name?.toString().toLowerCase() !== repo
      )
        throw new PublicationProblem(
          "failed",
          "The pull request is closed or belongs to another repository",
        );
      if (
        typeof baseBranch !== "string" ||
        typeof baseSha !== "string" ||
        typeof branch !== "string" ||
        typeof headSha !== "string"
      )
        throw new Unanswered(
          "GitHub did not describe the pull request comparison",
        );
      const names = Array.isArray(labels)
        ? labels.map((label) => object(label).name)
        : undefined;
      if (!names?.every((name) => typeof name === "string"))
        throw new Unanswered("GitHub did not list the pull request's labels");
      return { baseBranch, baseSha, branch, headSha, labels: names };
    },

    /** Open the draft, unless the branch already has a pull request. Throws
     * when the outcome is unknown. */
    async open(pull: PullRequest): Promise<Opened> {
      const shown = await find(pull);
      return shown ? { kind: "open", shown } : await create(pull);
    },
  };
}
