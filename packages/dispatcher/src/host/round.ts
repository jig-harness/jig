// Scope: what one repair round of a pull request answers. The hub names the
// threads and failed checks, and this host reads their texts at the forge with
// its own gh. A worker sees them only in the attempt's snapshot, as data that
// other people wrote.
import type { WorldReadReply } from "@jig/protocol/contract";
import type { WorkerSnapshotFile } from "@jig/protocol/worker-files";
import type { HostConfig } from "./config.ts";
import { clip, CUT } from "./issue.ts";
import { ProgramFailed, runTool } from "./process.ts";
import type { Offer } from "./slot.ts";

export type World = WorldReadReply["payload"];
export type RoundEvidence = Pick<
  WorkerSnapshotFile,
  "pr" | "threads" | "failedChecks"
>;
type Thread = NonNullable<RoundEvidence["threads"]>[number];
type Comment = NonNullable<Thread["comments"]>[number];
type FailedCheck = NonNullable<RoundEvidence["failedChecks"]>[number];
type Json = Readonly<Record<string, unknown>>;
type PullTarget = Extract<Offer["target"], { targetKind: "pr-branch" }>;

/** The skill a worker follows for each kind of round. */
export const PROCEDURES = {
  "review.respond": "resolve-review-comments",
  "ci.repair": "fix-ci",
} as const;
export type RoundKind = keyof typeof PROCEDURES;

/** The round an offer asks for, if it is one this host carries out. */
export function roundOf({ actionKind, target }: Offer) {
  return target.targetKind === "pr-branch" &&
    Object.hasOwn(PROCEDURES, actionKind)
    ? { kind: actionKind as RoundKind, target }
    : undefined;
}

const BODY_LIMIT = 8_192;
const LOG_LIMIT = 16_384;
/** The log of a whole job, and the texts of every thread of a round. */
const MAX_BYTES = 64 << 20;
/** What is kept of a log after the last error it names. */
const AFTER_ERROR = 2_048;
const MAX_COMMENTS = 50;
const PATH = /^(?!.*\.\.)[A-Za-z0-9._/-]{1,256}$/;

const OF_PULL = "pullRequest { number repository { nameWithOwner } }";
const COMMENT = "author { login } body createdAt";
const QUERY = `query JigRound($ids: [ID!]!) { nodes(ids: $ids) { id
  ... on PullRequestReviewThread { ${OF_PULL} path line comments(first: 100) { nodes { ${COMMENT} } } }
  ... on PullRequestReview { ${OF_PULL} ${COMMENT} } } }`;

const object = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};
const list = (value: unknown): readonly Json[] =>
  Array.isArray(value) ? value.map(object) : [];

function comment({ author, body, createdAt }: Json): Comment {
  const written = typeof body === "string" ? body.trim() : "";
  return {
    author: clip(String(object(author).login ?? "ghost"), 128) || "ghost",
    body: clip(written, BODY_LIMIT, CUT) || "(no text)",
    createdAtMs: Temporal.Instant.from(String(createdAt)).epochMilliseconds,
  };
}

/** A thread as the hub counted it: a comment that came later is for the next
 * round. */
function threadOf(
  { threadId, threadRevision }: Thread,
  node: Json | undefined,
  repo: string,
  { prNumber }: PullTarget,
): Thread {
  const pull = object(node?.pullRequest);
  if (
    !node ||
    pull.number !== prNumber ||
    String(object(pull.repository).nameWithOwner).toLowerCase() !== repo
  )
    throw new ProgramFailed("A thread of the round is not on the pull request");
  const { path, line, comments } = node;
  const written = comments ? list(object(comments).nodes) : [node];
  const kept = written
    .slice(0, threadRevision)
    .map(comment)
    .slice(-MAX_COMMENTS);
  const isPath = typeof path === "string" && PATH.test(path);
  return {
    threadId,
    threadRevision,
    ...(isPath ? { path } : {}),
    ...(typeof line === "number" ? { line } : {}),
    resolved: false,
    comments:
      typeof path === "string" && !isPath
        ? kept.map((one) => ({
            ...one,
            body: clip(`[On the file ${path}]\n${one.body}`, BODY_LIMIT, CUT),
          }))
        : kept,
  };
}

/** The end of a log, and the part that leads to its last error. */
function excerpt(log: string): string {
  const text = log
    // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal colours start with one.
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /gm, "");
  const error = text.lastIndexOf("##[error]");
  const end =
    error === -1 ? text.length : Math.min(text.length, error + AFTER_ERROR);
  return text
    .slice(Math.max(0, end - LOG_LIMIT), end)
    .toWellFormed()
    .trim();
}

export function roundReader(
  { gh }: Pick<HostConfig, "gh">,
  repo: string,
  limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
) {
  const api = (...args: string[]) =>
    runTool(gh, ["api", ...args], { ...limits, maxBytes: MAX_BYTES });

  async function threadsOf(asked: readonly Thread[], target: PullTarget) {
    if (!asked.length) return [];
    const ids = asked.flatMap(({ threadId }) => ["-f", `ids[]=${threadId}`]);
    const printed = await api("graphql", "-f", `query=${QUERY}`, ...ids);
    const { data } = object(JSON.parse(printed));
    const nodes = list(object(data).nodes);
    return asked.map((thread) =>
      threadOf(
        thread,
        nodes.find(({ id }) => id === thread.threadId),
        repo,
        target,
      ),
    );
  }

  /** What the check says of its failure. A log can be gone, and the check is
   * red all the same. */
  async function logOf({ provider, runId }: FailedCheck): Promise<string> {
    if (!/^\d+$/.test(runId)) return "";
    if (provider === "github-actions")
      return await api(`repos/${repo}/actions/jobs/${runId}/logs`);
    const { output } = object(
      JSON.parse(await api(`repos/${repo}/check-runs/${runId}`)),
    );
    const { title, summary, text } = object(output);
    return [title, summary, text].filter(Boolean).join("\n\n");
  }

  async function checkOf(check: FailedCheck): Promise<FailedCheck> {
    try {
      const logExcerpt = excerpt(await logOf(check));
      return logExcerpt ? { ...check, logExcerpt } : check;
    } catch (error) {
      if (!(error instanceof ProgramFailed) || limits.signal.aborted)
        throw error;
      return check;
    }
  }

  /** The evidence of the round, or an error that says why it cannot start. */
  return async (world: World, target: PullTarget): Promise<RoundEvidence> => {
    const { pr, threads = [], failedChecks = [] } = world;
    if (
      world.repo !== repo ||
      !pr ||
      pr.prNumber !== target.prNumber ||
      pr.branch !== target.branch ||
      pr.headSha !== target.headSha ||
      pr.baseSha !== target.baseSha
    )
      throw new ProgramFailed(
        "The hub describes another round than it offered",
      );
    const checks: FailedCheck[] = [];
    for (const check of failedChecks) checks.push(await checkOf(check));
    return {
      pr,
      threads: await threadsOf(threads, target),
      failedChecks: checks,
    };
  };
}
