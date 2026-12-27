// Scope: what GitHub shows of a write whose outcome nobody saw: a push, a pull
// request, a reply to a review thread or the thread's resolution. It tells a
// person what is there, and whether that is this very write. What is missing
// proves nothing, so a reading never says that a write did not happen.
import type { EffectTarget } from "@jig/protocol/contract";
import { fieldsOf } from "../adapters/source-bindings/answer-fields.ts";
import type { CallFailure } from "../adapters/source-bindings/github-calls.ts";
import { instantMs } from "../intake/values.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import type { AppliedProof } from "../storage/effect-outcomes.ts";
import { opensPullRequest } from "../storage/effects.ts";
import type { ForgeReader } from "./forge-reading.ts";

export interface WriteReading {
  /** What GitHub shows now, in words, and where. */
  readonly lines: readonly string[];
  readonly url: string | null;
  /** All that the words were made of, uncut, to tell two states apart. */
  readonly facts: readonly unknown[];
  /** What to record if this is the write. Without it GitHub shows none. */
  readonly proof?: AppliedProof;
  /** GitHub shows this very write, so nobody has to be asked. */
  readonly plain: boolean;
}

export interface UnknownWrite {
  readonly target: EffectTarget;
  readonly sentAtMs: number | null;
  /** The commit that the attempt pushed to the branch of its pull request. */
  readonly pushedCommit: string | undefined;
}

export interface ReadingBounds {
  readonly nowMs: number;
  readonly withinMs: number;
  readonly signal: AbortSignal;
}

/** GitHub did not answer, so nothing is known of the write. */
class Unread extends Error {}

type Push = Extract<EffectTarget, { expectedNewHeadSha: string }>;
type Opening = Extract<EffectTarget, { action: "pr-open" }>;
type Threaded = Extract<EffectTarget, { prNumber: number; bodyDigest: string }>;

/** GitHub's clock and the Hub's may differ by this much. */
const SKEW_MS = 60_000;
const EXCERPT = 160;
const SHOWN_COMMENTS = 3;

const str = (value: unknown) => (typeof value === "string" ? value : undefined);
const items = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];
const digestOf = (body: string) => digestBytes(new TextEncoder().encode(body));
const short = (sha: string) => sha.slice(0, 10);
const encoded = (branch: string) =>
  branch.split("/").map(encodeURIComponent).join("/");

/** Whether GitHub's moment is not before the write was sent. */
const since = (at: unknown, sentAtMs: number | null) =>
  sentAtMs !== null && (instantMs(at) ?? 0) >= sentAtMs - SKEW_MS;

/** A link that GitHub itself gave, and nothing else. */
const linkOf = (value: unknown) => {
  const url = str(value);
  return url?.startsWith("https://github.com/") && url.length <= 2_048
    ? url
    : null;
};

function excerpt(body: string): string {
  const said = body
    .replace(/<!--[\s\S]*?(-->|$)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toWellFormed();
  return said.length > EXCERPT
    ? `${said.slice(0, EXCERPT).toWellFormed()}…`
    : said || "(no text)";
}

/** The marks the publisher puts behind the text of a pull request. */
const withoutMarks = (body: string) =>
  body
    .replace(/\r\n/g, "\n")
    .replace(
      /\n\n<!-- jig:publication [0-9a-f]{32} -->(\n<!-- jig:hub [A-Za-z0-9._-]{1,128} -->)?\s*$/,
      "",
    );

const PULL = "number repository { nameWithOwner }";
const COMMENTS = `comments(last: 100) { nodes { id url body createdAt author { login } } }`;
const THREAD_QUERY = `query JigUnknownWrite($id: ID!) { node(id: $id) { __typename
  ... on PullRequestReviewThread { isResolved resolvedBy { login } ${COMMENTS} pullRequest { ${PULL} } }
  ... on PullRequestReview { url pullRequest { ${PULL} ${COMMENTS} } } } }`;

function parsed(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch (error) {
    throw new Unread("no JSON", { cause: error });
  }
}

function readerOf(
  forge: ForgeReader,
  repo: string,
  { nowMs, withinMs, signal }: ReadingBounds,
) {
  const bounds = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(withinMs)]),
    deadlineAt: nowMs + withinMs,
    repository: repo.toLowerCase(),
  };
  const unread = ({ code }: CallFailure) => new Unread(code);
  /** What is at the path, or undefined when nothing is there. */
  async function get(path: string): Promise<unknown> {
    const answer = await forge.rest({
      ...bounds,
      path: `repos/${repo}/${path}`,
    });
    if (answer.ok) return parsed(answer.value.body);
    if (answer.failure.code === "not-found") return undefined;
    throw unread(answer.failure);
  }
  /** A list that is empty when nothing matches. A repository that the Hub may
   * not read answers "not found" instead. */
  async function list(path: string): Promise<readonly unknown[]> {
    const found = await get(path);
    if (!Array.isArray(found)) throw new Unread("no list");
    return found;
  }
  return {
    get,
    list,
    /** Whether the history that ends at `head` has the commit in it. */
    async contains(head: string, commit: string): Promise<boolean> {
      if (head === commit) return true;
      // The second page leaves out the changed files.
      const compared = fieldsOf(
        await get(`compare/${commit}...${head}?per_page=1&page=2`),
      );
      return compared?.status === "ahead" || compared?.status === "identical";
    },
    async thread(threadId: string) {
      if (!forge.graphql) throw new Unread("no reader");
      const answer = await forge.graphql({
        ...bounds,
        query: THREAD_QUERY,
        variables: { id: threadId },
      });
      if (!answer.ok) throw unread(answer.failure);
      return fieldsOf(fieldsOf(answer.value)?.node);
    },
  };
}
type Reader = ReturnType<typeof readerOf>;

const pullsFrom = (reader: Reader, repo: string, branch: string, base = "") =>
  reader.list(
    `pulls?${new URLSearchParams({
      state: "all",
      head: `${repo.split("/")[0]}:${branch}`,
      ...(base ? { base } : {}),
      per_page: "20",
    })}`,
  );

async function pushReading(
  reader: Reader,
  { repo, branch, expectedNewHeadSha: commit }: Push,
  observedAtMs: number,
): Promise<WriteReading> {
  const refs = await reader.list(`git/matching-refs/heads/${encoded(branch)}`);
  const ref = `refs/heads/${branch}`;
  const head = str(
    fieldsOf(refs.map(fieldsOf).find((one) => one?.ref === ref)?.object)?.sha,
  );
  const facts = [head ?? null];
  const made = (line: string, url: string): WriteReading => ({
    lines: [line],
    url,
    facts,
    proof: {
      kind: "git-push-applied",
      observedCommitSha: commit,
      observedAtMs,
    },
    plain: true,
  });
  const home = `https://github.com/${repo}`;
  const at = `${home}/commits/${encoded(branch)}`;
  if (head && (await reader.contains(head, commit)))
    return made(
      head === commit
        ? `The branch ${branch} is at commit ${short(commit)}.`
        : `The branch ${branch} has commit ${short(commit)} in it. It is at ${short(head)} now.`,
      `${home}/commit/${commit}`,
    );
  // The branch may have been rewritten or removed after the push arrived.
  const moves = items(
    await reader
      .get(`activity?${new URLSearchParams({ ref, per_page: "100" })}`)
      .catch(() => undefined),
  ).map(fieldsOf);
  const moved = moves.find((one) => one?.ref === ref && one.after === commit);
  if (moved)
    return made(
      `GitHub's history of the branch ${branch} has the push of commit ${short(commit)}. The branch ${head ? `is at ${short(head)}` : "is gone"} now.`,
      `${home}/commit/${commit}`,
    );
  if (head)
    return {
      lines: [
        `The branch ${branch} is at commit ${short(head)}, and commit ${short(commit)} is not in it.`,
      ],
      url: at,
      facts,
      plain: false,
    };
  for (const pull of (await pullsFrom(reader, repo, branch)).map(fieldsOf)) {
    const from = fieldsOf(pull?.head);
    const last = str(from?.sha);
    if (from?.ref === branch && last && (await reader.contains(last, commit)))
      return made(
        `The branch ${branch} is gone. Its pull request #${pull?.number} has commit ${short(commit)}.`,
        linkOf(pull?.html_url) ?? `${home}/commit/${commit}`,
      );
  }
  return {
    lines: [`There is no branch ${branch}, and no pull request had it.`],
    url: `${home}/branches`,
    facts,
    plain: false,
  };
}

/** The pull request in this answer, if it joins the branches of the write. */
function pullBetween(
  { repo, headBranch, baseBranch }: Opening,
  answer: unknown,
) {
  const pull = fieldsOf(answer);
  const head = fieldsOf(pull?.head);
  const headRepo = str(fieldsOf(head?.repo)?.full_name);
  const last = str(head?.sha);
  return typeof pull?.number === "number" &&
    headRepo?.toLowerCase() === repo.toLowerCase() &&
    head?.ref === headBranch &&
    fieldsOf(pull.base)?.ref === baseBranch &&
    last
    ? {
        number: pull.number,
        last,
        title: str(pull.title) ?? "",
        body: str(pull.body) ?? "",
        state: pull.merged_at ? "merged" : (str(pull.state) ?? "unknown"),
        createdAt: pull.created_at,
        url: linkOf(pull.html_url),
      }
    : undefined;
}

async function openingReading(
  reader: Reader,
  target: Opening,
  { sentAtMs, pushedCommit }: UnknownWrite,
  observedAtMs: number,
): Promise<WriteReading> {
  const { repo, headBranch, baseBranch, titleDigest, bodyDigest } = target;
  const found = [];
  for (const answer of await pullsFrom(reader, repo, headBranch, baseBranch)) {
    const pull = pullBetween(target, answer);
    if (!pull) continue;
    const hasCommit =
      pushedCommit !== undefined &&
      (await reader.contains(pull.last, pushedCommit));
    const hasText =
      digestOf(pull.title) === titleDigest &&
      digestOf(withoutMarks(pull.body)) === bodyDigest;
    found.push({
      ...pull,
      hasCommit,
      hasText,
      isThis: hasCommit && hasText && since(pull.createdAt, sentAtMs),
    });
  }
  const fits = found.filter(({ hasCommit }) => hasCommit);
  const pull = fits.find(({ isThis }) => isThis) ?? fits[0];
  const branches = `from ${headBranch} into ${baseBranch}`;
  return {
    lines: found.length
      ? found
          .slice(0, SHOWN_COMMENTS)
          .map(
            ({ number, title, state, hasCommit, hasText }) =>
              `Pull request #${number} ${branches} is ${state}: ${excerpt(title)}${hasCommit ? "" : " (without the pushed commit)"}${hasText ? "" : " (its title or text is not what was sent)"}`,
          )
      : [`There is no pull request ${branches}.`],
    url:
      pull?.url ??
      found[0]?.url ??
      `https://github.com/${repo}/pulls?q=${encodeURIComponent(`is:pr head:${headBranch}`)}`,
    facts: found.map(({ number, last, title, body, state }) => [
      number,
      last,
      state,
      digestOf(title),
      digestOf(body),
    ]),
    ...(pull && pushedCommit
      ? {
          proof: {
            kind: "forge-write-applied",
            forgeRecordId: String(pull.number),
            pullRequest: {
              repo,
              baseBranch,
              headBranch,
              headCommitSha: pushedCommit,
            },
            observedAtMs,
          },
        }
      : {}),
    plain: fits.length === 1 && pull?.isThis === true,
  };
}

/** The comments that GitHub shows whole enough to compare. */
const commentsIn = (nodes: unknown) =>
  items(nodes).flatMap((value) => {
    const comment = fieldsOf(value);
    const id = str(comment?.id);
    const body = str(comment?.body);
    if (id === undefined || body === undefined) return [];
    return [
      {
        id,
        body,
        url: linkOf(comment?.url),
        author: str(fieldsOf(comment?.author)?.login) ?? "a deleted account",
        at: str(comment?.createdAt) ?? "",
      },
    ];
  });

/** Whether the thread is resolved, and by whom. A resolution is a state and no
 * new record, so whoever made it, nothing is left to send. The host that sent
 * it settles it by the same rule. */
function resolutionReading(
  node: ReturnType<typeof fieldsOf>,
  proof: AppliedProof,
): Omit<WriteReading, "url"> {
  if (node?.isResolved !== true)
    return {
      lines: ["The review thread is not resolved."],
      facts: [false],
      plain: false,
    };
  const by = str(fieldsOf(node.resolvedBy)?.login);
  return {
    facts: [true, by ?? null],
    lines: [`The review thread is resolved${by ? `, by ${by}` : ""}.`],
    proof,
    plain: true,
  };
}

async function threadReading(
  reader: Reader,
  { repo, prNumber, action, bodyDigest }: Threaded,
  threadId: string,
  sentAtMs: number | null,
  observedAtMs: number,
): Promise<WriteReading> {
  const made = (forgeRecordId: string): AppliedProof => ({
    kind: "forge-write-applied",
    forgeRecordId,
    observedAtMs,
  });
  const pullUrl = `https://github.com/${repo}/pull/${prNumber}`;
  const node = await reader.thread(threadId);
  const pull = fieldsOf(node?.pullRequest);
  if (
    pull?.number !== prNumber ||
    str(fieldsOf(pull.repository)?.nameWithOwner)?.toLowerCase() !==
      repo.toLowerCase()
  )
    return {
      lines: [
        `The review thread is not on pull request #${prNumber} any more.`,
      ],
      url: pullUrl,
      facts: [],
      plain: false,
    };
  const isThread = node?.__typename === "PullRequestReviewThread";
  const comments = commentsIn(
    fieldsOf((isThread ? node : pull)?.comments)?.nodes,
  );
  const first = comments[0]?.url ?? pullUrl;
  if (action === "resolve-thread")
    return { url: first, ...resolutionReading(node, made(threadId)) };
  const facts = comments.map(({ id, body }) => [id, digestOf(body)]);
  // The digest covers the hidden mark that the host gives each reply of an
  // attempt, so the same words of somebody else, or of another round, differ.
  const reply = comments.find(
    ({ body }) => digestOf(body.replace(/\r\n/g, "\n")) === bodyDigest,
  );
  const said = ({ author, at, body }: (typeof comments)[number]) =>
    `${author} wrote at ${at}: ${excerpt(body)}`;
  if (reply)
    return {
      lines: [said(reply)],
      facts,
      url: reply.url ?? first,
      proof: made(reply.id),
      plain: true,
    };
  // Somebody may have edited the reply, so what came after it is shown.
  const later = comments.filter(({ at }) => since(at, sentAtMs));
  const [nearest] = later;
  return {
    lines: nearest
      ? [
          "No comment has the text that was sent. Written since then:",
          ...later.slice(0, SHOWN_COMMENTS).map(said),
        ]
      : ["Nothing was written there since it was sent."],
    url: nearest?.url ?? first,
    facts,
    ...(nearest ? { proof: made(nearest.id) } : {}),
    plain: false,
  };
}

/** What was sent, in words. A text that its host handed over is not in them. */
export function sentLines(target: EffectTarget): readonly string[] {
  if ("expectedNewHeadSha" in target)
    return [
      `Commit ${short(target.expectedNewHeadSha)} to the branch ${target.branch} of ${target.repo}`,
    ];
  if (opensPullRequest(target))
    return [
      `A draft pull request from ${target.headBranch} into ${target.baseBranch} of ${target.repo}`,
    ];
  if ("threadId" in target && target.threadId && "prNumber" in target)
    return [
      `${target.action === "resolve-thread" ? "The resolution of" : "A reply to"} a review thread on pull request #${target.prNumber} of ${target.repo}`,
    ];
  return [];
}

/** Look at the write's destination, or undefined when the Hub does not read
 * it or got no answer. */
export async function readWrite(
  forge: ForgeReader,
  write: UnknownWrite,
  bounds: ReadingBounds,
): Promise<WriteReading | undefined> {
  const { target, sentAtMs } = write;
  if (!("repo" in target)) return undefined;
  const reader = readerOf(forge, target.repo, bounds);
  try {
    if ("expectedNewHeadSha" in target)
      return await pushReading(reader, target, bounds.nowMs);
    if (opensPullRequest(target))
      return await openingReading(reader, target, write, bounds.nowMs);
    if (
      "threadId" in target &&
      target.threadId &&
      (target.action === "reply-thread" || target.action === "resolve-thread")
    )
      return await threadReading(
        reader,
        target,
        target.threadId,
        sentAtMs,
        bounds.nowMs,
      );
    return undefined;
  } catch (error) {
    if (error instanceof Unread || bounds.signal.aborted) return undefined;
    throw error;
  }
}
