/**
 * Reading and rewriting a pull request's body by read-modify-write against
 * its `updated_at`, so a person's edit to the body is not silently
 * overwritten.
 *
 * The forge has no compare-and-set on a body. The change is built from one
 * read, the body is read again just before the write, and a body that moved
 * in between is rebuilt from the newer read, up to `WRITE_ATTEMPTS` times.
 * That leaves a person's edit at risk only inside one request's latency,
 * not inside a round. After the write the body is read back and the change
 * confirmed in it. Every forge call carries the plugin's `gh` deadline.
 */
import { summaryAnswerBlocks } from "../../../../../../plugin/shared/summary-answer-blocks.ts";
import { isRecord, valueAt } from "../../../../../../plugin/shared/guards.ts";
import {
  ghCall,
  type RunOptions,
} from "../../../../../../plugin/shared/proc.ts";
import { ghRepoEnvFor } from "../../../../../../plugin/shared/gh-repo-env.ts";
import { isGithubRepositorySlug } from "../../../../../../plugin/shared/forge-logins.ts";
import { ghRunFailure } from "../../../../../../plugin/shared/outbound/github.ts";
import {
  readGitHubRepositoryLogin,
  repositoryAuthorTrust,
} from "../../../shared/trusted-authors.ts";
import { SECTION_ANCHOR } from "../../../shared/review-threads/deferred-section.ts";

const WRITE_ATTEMPTS = 3;

/** The forge could not read or write the body, or it kept moving. */
class PrBodyError extends Error {
  override name = "PrBodyError";
}

export interface PrBody {
  body: string;
  updatedAt: string;
  /** The pull request's web url. */
  url: string;
}

/**
 * A `**deferred**` answer that links the section, so its entry must be there:
 * a resolved review thread's reply, keyed on the thread's first comment, or a
 * summary finding's answer, keyed on the fingerprint its marker carries.
 */
export type DeferredReply =
  | {
      /** The thread's first comment: the source its deferred entry is keyed on. */
      thread: string;
      /** The `**deferred**` reply itself. */
      reply: string;
    }
  | {
      /** The summary finding's fingerprint, from its answer's marker. */
      fingerprint: string;
      /** The `**deferred**` answer comment itself. */
      reply: string;
    };

/**
 * A comment that may answer a finding, as the forge returns it: a reply on a
 * resolved review thread (with the thread's first comment), or a top-level
 * comment on the pull request.
 */
export interface AnswerComment {
  /** The thread's first comment; absent on a top-level comment. */
  thread?: string;
  url: string;
  body: string;
  /** The forge's `author_association` for the comment's author. */
  association: string;
  trustedAuthor?: boolean;
}

/**
 * What the scripts need of the forge: a pull request's body, read and
 * written, and every comment that may answer one of its findings, complete
 * or refused.
 */
export interface PrBodyForge {
  read(pr: string): Promise<PrBody>;
  /** Writes `body` over the body `expected` was read from; a body that moved since throws `PrBodyMoved`. */
  write(pr: string, body: string, expected: PrBody): Promise<void>;
  answers(pr: string): Promise<AnswerComment[]>;
  /** The file each review thread is on, by the thread's first comment. */
  threadPaths(pr: string): Promise<Map<string, string>>;
}

/** A fingerprint as `answer-summary-finding.ts` writes it into its marker. */
const ADDRESSED_MARKER =
  /<!-- drive-pr-addressed: ([A-Za-z0-9][A-Za-z0-9._-]*)/g;

/** A character that continues a url, so a link ending before it is another. */
const URL_CHAR = /[\w/%#?&=+~-]/;

/**
 * Whether `body` links the `## Deferred` section of the pull request at
 * `prUrl`: the exact url and anchor, not part of a longer url on either side.
 */
function linksSection(body: string, prUrl: string): boolean {
  const link = `${prUrl}#${SECTION_ANCHOR}`;
  for (let i = body.indexOf(link); i !== -1; i = body.indexOf(link, i + 1)) {
    const before = body[i - 1] ?? "";
    const after = body[i + link.length] ?? "";
    if (
      !/[\w/.:]/.test(before) &&
      !URL_CHAR.test(before) &&
      !URL_CHAR.test(after)
    )
      return true;
  }
  return false;
}

/**
 * The answers that defer a finding into the section of the pull request at
 * `prUrl`: a trusted author's comment that opens with `**deferred**` and
 * links that section. A thread reply is keyed on its thread; a top-level
 * answer on each fingerprint its `drive-pr-addressed` markers name. The same
 * shape from anyone else, or linking another section, defers nothing here.
 */
export function deferredReplies(
  answers: AnswerComment[],
  prUrl: string,
): DeferredReply[] {
  return answers
    .filter((answer) => answer.trustedAuthor === true)
    .flatMap((answer): DeferredReply[] => {
      const isDeferred = (body: string): boolean =>
        body.startsWith("**deferred**") && linksSection(body, prUrl);
      if (answer.thread !== undefined) {
        return isDeferred(answer.body)
          ? [{ thread: answer.thread, reply: answer.url }]
          : [];
      }
      return summaryAnswerBlocks(answer.body)
        .filter(isDeferred)
        .flatMap((body) =>
          [...body.matchAll(ADDRESSED_MARKER)].map((m) => ({
            fingerprint: m[1] ?? "",
            reply: answer.url,
          })),
        );
    });
}

/** The review threads, each with its comments' urls, bodies and authors. */
const THREADS_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isResolved
          comments(first: 100) { pageInfo { hasNextPage } nodes { url body authorAssociation author { login __typename } } }
        }
      }
    }
  }
}`;

/** Each review thread's first comment and the file it is on. */
const THREAD_PATHS_QUERY = `query($owner: String!, $name: String!, $pr: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      reviewThreads(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes { path comments(first: 1) { nodes { url } } }
      }
    }
  }
}`;

/** A thread whose first comment is gone, or that is on no file, keys nothing and is left out. */
const THREAD_PATHS_JQ = `.data.repository.pullRequest.reviewThreads.nodes[] | {thread: .comments.nodes[0].url, path} | select(.thread != null and .path != null) | @json`;

/**
 * Each resolved thread's first comment, whether its comments were cut at the
 * page, and its replies, one JSON object per line. A cut thread is refused
 * whatever its visible replies say: a reply past the page is one the census
 * cannot see.
 */
const THREAD_REPLIES_JQ = `.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved) | {thread: .comments.nodes[0].url, truncated: .comments.pageInfo.hasNextPage, replies: [.comments.nodes[1:][] | {url, body, association: .authorAssociation, login: (.author.login // ""), accountType: (.author.__typename // "")}]} | @json`;

/** Each top-level comment, one JSON object per line. */
const COMMENTS_JQ = `.[] | {url: .html_url, body: (.body // ""), association: .author_association, login: (.user.login // "")} | @json`;

/** The JSON lines `gh … --jq` printed, each checked by `ok`. */
function jsonLines<T>(
  raw: string,
  ok: (v: unknown) => v is T,
  why: string,
): T[] {
  return raw
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => {
      const v: unknown = JSON.parse(l);
      if (!ok(v)) throw new PrBodyError(why);
      return v;
    });
}

type Comment = Omit<AnswerComment, "thread"> & {
  login: string;
  /** The author's `__typename`; the REST listing has none and names a bot in full. */
  accountType?: string;
};

const isComment = (v: unknown): v is Comment =>
  isRecord(v) &&
  typeof v.url === "string" &&
  typeof v.body === "string" &&
  typeof v.association === "string" &&
  typeof v.login === "string";

interface ThreadLine {
  thread: string;
  truncated: boolean;
  replies: Comment[];
}

const isThreadLine = (v: unknown): v is ThreadLine =>
  isRecord(v) &&
  typeof v.thread === "string" &&
  typeof v.truncated === "boolean" &&
  Array.isArray(v.replies) &&
  v.replies.every(isComment);

const isThreadPath = (v: unknown): v is { thread: string; path: string } =>
  isRecord(v) && typeof v.thread === "string" && typeof v.path === "string";

async function gh(
  args: string[],
  options: Pick<RunOptions, "stdin" | "beforeStart"> = {},
): Promise<string> {
  const r = await ghCall(args, options);
  if (r.timedOut)
    throw new PrBodyError(`gh ${args[0] ?? ""} ran past its deadline`);
  if (r.code !== 0)
    throw new PrBodyError(
      `gh exited ${r.code}: ${r.stderr.trim().split("\n").at(-1) ?? ""}`,
    );
  return r.stdout;
}

/** Bind the signed-in identity and permission reads to the selected GitHub host. */
async function deferredAuthorTrust() {
  const repo = await ghCall(["repo", "view", "--json", "nameWithOwner,url"], {
    timeoutSec: 10,
  });
  if (repo.code !== 0)
    throw new PrBodyError(
      "could not identify the repository for deferred answers",
      { cause: ghRunFailure(repo) },
    );
  const details: unknown = JSON.parse(repo.stdout);
  const slug = valueAt(details, "nameWithOwner");
  const url = valueAt(details, "url");
  const host =
    typeof url === "string" ? /^https:\/\/([^/]+)\//.exec(url)?.[1] : undefined;
  if (
    typeof slug !== "string" ||
    !isGithubRepositorySlug(slug) ||
    host === undefined
  )
    throw new PrBodyError(
      "the forge returned no repository name or host for deferred answers",
    );
  const env = { ...ghRepoEnvFor(slug), GH_HOST: host };
  const self = await readGitHubRepositoryLogin(slug, { env });
  return { trust: repositoryAuthorTrust(slug, { env }), self };
}

/** The forge through the signed-in `gh` client. */
export function ghPrBodyForge(): PrBodyForge {
  return {
    async read(pr) {
      const raw = await gh([
        "api",
        `repos/{owner}/{repo}/pulls/${pr}`,
        "--jq",
        '{body: (.body // ""), updatedAt: .updated_at, url: .html_url}',
      ]);
      const v: unknown = JSON.parse(raw);
      if (
        !isRecord(v) ||
        typeof v.body !== "string" ||
        typeof v.updatedAt !== "string" ||
        typeof v.url !== "string"
      )
        throw new PrBodyError(`pull request #${pr} could not be read`);
      return { body: v.body, updatedAt: v.updatedAt, url: v.url };
    },
    async write(pr, body, expected) {
      const unchanged = async () => {
        if (moved(expected, await this.read(pr))) throw new PrBodyMoved();
      };
      await gh(
        [
          "api",
          "--method",
          "PATCH",
          `repos/{owner}/{repo}/pulls/${pr}`,
          "--input",
          "-",
        ],
        { stdin: JSON.stringify({ body }), beforeStart: unchanged },
      );
    },
    async answers(pr) {
      const threads = jsonLines(
        await gh([
          "api",
          "graphql",
          "--paginate",
          "-f",
          `query=${THREADS_QUERY}`,
          "-F",
          "owner={owner}",
          "-F",
          "name={repo}",
          "-F",
          `pr=${pr}`,
          "--jq",
          THREAD_REPLIES_JQ,
        ]),
        isThreadLine,
        `pull request #${pr}'s review threads could not be read`,
      );
      const cut = threads.find((t) => t.truncated);
      if (cut !== undefined)
        throw new PrBodyError(
          `${cut.thread} has more than 100 comments, so its **deferred** replies cannot all be read; check that thread's entry by hand`,
        );
      const comments = jsonLines(
        await gh([
          "api",
          "--paginate",
          `repos/{owner}/{repo}/issues/${pr}/comments`,
          "--jq",
          COMMENTS_JQ,
        ]),
        isComment,
        `pull request #${pr}'s comments could not be read`,
      );
      const answers = [
        ...threads.flatMap((t) =>
          t.replies.map((r) => ({ ...r, thread: t.thread })),
        ),
        ...comments,
      ].filter((comment) => comment.body.includes("**deferred**"));
      if (answers.length === 0) return [];
      const { trust, self } = await deferredAuthorTrust();
      const verified: AnswerComment[] = [];
      for (const { login, accountType, ...answer } of answers) {
        verified.push({
          ...answer,
          trustedAuthor:
            (await trust(login, answer.association, self, accountType)) ===
            true,
        });
      }
      return verified;
    },
    async threadPaths(pr) {
      const lines = jsonLines(
        await gh([
          "api",
          "graphql",
          "--paginate",
          "-f",
          `query=${THREAD_PATHS_QUERY}`,
          "-F",
          "owner={owner}",
          "-F",
          "name={repo}",
          "-F",
          `pr=${pr}`,
          "--jq",
          THREAD_PATHS_JQ,
        ]),
        isThreadPath,
        `pull request #${pr}'s review threads could not be read`,
      );
      return new Map(lines.map((l) => [l.thread, l.path]));
    },
  };
}

/** The body was edited between its reading and its writing. */
class PrBodyMoved extends PrBodyError {
  constructor() {
    super("the pull request's body was edited meanwhile");
  }
}

/** Whether the body read now is another than the one read before. */
const moved = (before: PrBody, now: PrBody): boolean =>
  now.updatedAt !== before.updatedAt || now.body !== before.body;

/**
 * Apply `change` to the pull request's body. `change` returns the new body,
 * or `null` when the body already holds what it would add. `holds` confirms
 * the change in the body read back after the write.
 */
export async function updatePrBody(
  forge: PrBodyForge,
  pr: string,
  change: (body: string) => string | null,
  holds: (body: string) => boolean,
): Promise<{ url: string; changed: boolean }> {
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
    const first = await forge.read(pr);
    const next = change(first.body);
    if (next === null) return { url: first.url, changed: false };
    if (moved(first, await forge.read(pr))) continue;
    try {
      await forge.write(pr, next, first);
    } catch (error) {
      if (error instanceof PrBodyMoved) continue;
      throw error;
    }
    const after = await forge.read(pr);
    if (holds(after.body)) return { url: after.url, changed: true };
  }
  throw new PrBodyError(
    `pull request #${pr}'s body kept changing under ${WRITE_ATTEMPTS} attempts to write it; nothing was lost, run again`,
  );
}
