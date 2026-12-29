// Scope: what one repair round of a pull request answers. The hub names the
// threads and failed checks, and this host reads their texts at the forge with
// its own gh. A worker sees them only in the attempt's snapshot, as data that
// other people wrote.
import type { WorldReadReply } from "@jig/protocol/contract";
import { githubAuthorTrust } from "@jig/protocol/author-trust";
import {
  DEFAULT_HOLD_LABELS,
  matchedHoldLabel,
} from "@jig/protocol/hold-labels";
import type { WorkerSnapshotFile } from "@jig/protocol/worker-files";
import { decodeUnfencedBacklog } from "../../../../plugin/shared/review-summary/backlog.ts";
import { dropped } from "../../../../plugin/shared/dropped.ts";
import { ghCall, type GhCallName, type GhCallValues } from "../gh-calls.ts";
import type { HostConfig } from "./config.ts";
import type { Workflow } from "./harness.ts";
import { hubUnreachable } from "./hub.ts";
import { IssueIneligible, snapshotComment } from "./issue.ts";
import { pause } from "./lease.ts";
import { ProgramFailed, runGh, ToolFailed } from "./process.ts";
import { logExcerpt, type JobLog } from "./round-log.ts";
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
  "conflict.resolve": "resolve-conflicts",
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

/** What a worker does for an offer, if this host carries it out. */
export const workflowOf = (offer: Offer): Workflow | undefined => {
  const { targetKind } = offer.target;
  if (targetKind === "pickup") return "pickup";
  if (targetKind === "followup") return "followup.execute";
  return roundOf(offer)?.kind;
};

const BODY_LIMIT = 8_192;
/** The longest path that a checkout can hold. */
const RAW_PATH_LIMIT = 4_096;
/** The log of a whole job, and the texts of every thread of a round. */
const MAX_BYTES = 64 << 20;
const MAX_COMMENTS = 50;
const MAX_OTHER_JOBS = 3;
const PATH = /^(?!.*\.\.)[A-Za-z0-9._/-]{1,256}$/;

const object = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};
const list = (value: unknown): readonly Json[] =>
  Array.isArray(value) ? value.map(object) : [];

/** Keep the excerpt bounded while including early and late failures. */
function sampleJobs(jobs: readonly Json[]): readonly Json[] {
  if (jobs.length <= MAX_OTHER_JOBS) return jobs;
  const stride = (jobs.length - 1) / (MAX_OTHER_JOBS - 1);
  return Array.from({ length: MAX_OTHER_JOBS }, (_, index) =>
    jobs.at(Math.round(index * stride)),
  ).filter((job) => job !== undefined);
}

function comment(node: Json): Comment[] {
  const { author, body, createdAt } = node;
  return snapshotComment(
    String(object(author).login ?? "") || "ghost",
    typeof body === "string" ? body : "",
    Temporal.Instant.from(String(createdAt)).epochMilliseconds,
    githubAuthorTrust(node),
  );
}

/** The severe findings that the reviewer recorded in a comment that no reader of
 * the page sees, each as the record has it. The Hub counts them, so the worker
 * needs their words. */
function recordedFindings(body: string): readonly string[] {
  try {
    return decodeUnfencedBacklog(body)
      .filter(({ severity }) => /^(?:blocker|high)$/i.test(severity))
      .map(
        ({ path, line, severity, comment: said }) =>
          `${JSON.stringify({ path, line, severity, comment: said })}\n`,
      );
  } catch (error) {
    dropped(error, "the text a reader sees is still the round's evidence");
    return [];
  }
}

/** A text in pieces that each fit one comment of the snapshot, with every line
 * that fits one whole. GitHub's limit on a comment keeps them well below the
 * most comments a thread may have. */
function pieces(text: string): readonly string[] {
  const parts: string[] = [];
  let part = "";
  const chunks = text
    .split(/(?<=\n)/)
    .flatMap((line) =>
      line.trimEnd().length <= BODY_LIMIT
        ? line
        : (line.match(/[\s\S]{1,4000}/gu) ?? []),
    );
  for (const chunk of chunks) {
    if (part && part.length + chunk.length > BODY_LIMIT) {
      parts.push(part);
      part = "";
    }
    part += chunk;
  }
  return [...parts, part];
}

/** The text that a reader of the page sees. A comment without an end hides
 * all that follows it, up to the next one. */
function withoutComments(text: string): string {
  const [first = "", ...hidden] = text.split("<!--");
  const seen = hidden.map((part) => {
    const end = part.indexOf("-->");
    return end === -1 ? "" : part.slice(end + 3);
  });
  return [first, ...seen].join("");
}

/** A summary whole, in as many comments as it needs, and nothing but its
 * author's words. The hidden comments stay out, except the severe findings they
 * record, which come first. */
function summaryParts(node: Json): Comment[] {
  const written = typeof node.body === "string" ? node.body : "";
  const text = [
    ...recordedFindings(written),
    withoutComments(written).trim(),
  ].join("");
  return pieces(text).flatMap((body) => comment({ ...node, body }));
}

function pullLabelNames(raw: unknown): readonly string[] {
  if (!Array.isArray(raw))
    throw new ToolFailed("The pull request's labels could not be read");
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") names.push(item);
    else if (
      typeof item === "object" &&
      item !== null &&
      typeof Reflect.get(item, "name") === "string"
    )
      names.push(String(Reflect.get(item, "name")));
    else throw new ToolFailed("The pull request's labels could not be read");
  }
  return names;
}

/** Fail closed when the pull request is no longer open, carries a hold label,
 * or returned incomplete label metadata. */
function checkGraphqlPull(pull: Json, holdLabels: readonly string[]) {
  if (typeof pull.state !== "string")
    throw new ToolFailed("The pull request's state could not be read");
  if (pull.state.toUpperCase() !== "OPEN")
    throw new IssueIneligible("The pull request is not open");
  if (!holdLabels.length) return;
  const labels = object(pull.labels);
  const pageInfo = object(labels.pageInfo);
  if (typeof pageInfo.hasNextPage !== "boolean")
    throw new ToolFailed("The pull request's labels could not be read");
  const names = pullLabelNames(labels.nodes);
  const hold = matchedHoldLabel(names, holdLabels);
  if (hold) throw new IssueIneligible(`The pull request has the label ${hold}`);
  if (pageInfo.hasNextPage)
    throw new ToolFailed("The pull request has too many labels to check holds");
}

/** A path in another form than a snapshot's `path`, whole or not at all: a part
 * of one would name another file. */
const rawPathOf = (path: unknown): Pick<Thread, "rawPath"> =>
  typeof path === "string" && path && path.length <= RAW_PATH_LIMIT
    ? { rawPath: path.toWellFormed() }
    : {};

/** A thread as the hub counted it: a comment that came later is for the next
 * round. */
function threadOf(
  { threadId, threadRevision }: Thread,
  node: Json | undefined,
  repo: string,
  { prNumber }: PullTarget,
  holdLabels: readonly string[],
): Thread {
  const pull = object(node?.pullRequest);
  if (
    !node ||
    pull.number !== prNumber ||
    String(object(pull.repository).nameWithOwner).toLowerCase() !== repo
  )
    throw new ProgramFailed("A thread of the round is not on the pull request");
  checkGraphqlPull(pull, holdLabels);
  const { path, line, comments } = node;
  const kept = comments
    ? list(object(comments).nodes)
        .slice(0, threadRevision)
        .flatMap(comment)
        .slice(-MAX_COMMENTS)
    : summaryParts(node);
  const isPath = typeof path === "string" && PATH.test(path);
  return {
    threadId,
    threadRevision,
    ...(isPath ? { path } : {}),
    ...(isPath ? {} : rawPathOf(path)),
    ...(comments ? {} : { isSummary: true as const }),
    ...(typeof line === "number" ? { line } : {}),
    resolved: false,
    comments: kept,
  };
}

const failedSteps = (job: Json) =>
  list(job.steps)
    .filter(
      ({ conclusion, name }) =>
        conclusion === "failure" && typeof name === "string",
    )
    .map(({ name }) => String(name));

export function roundReader(
  { gh }: Pick<HostConfig, "gh">,
  repo: string,
  limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
  holdLabels: readonly string[] = DEFAULT_HOLD_LABELS,
) {
  const call = (name: GhCallName, values: GhCallValues) =>
    runGh(gh, ghCall(name, values), { ...limits, maxBytes: MAX_BYTES });

  /** One GitHub read for rounds that fetch no review threads (`ci.repair` and
   * `conflict.resolve`), refusing closed or held pull requests before launch. */
  async function checkPullState(target: PullTarget) {
    const printed = await call("roundPullRead", {
      repo,
      pr: String(target.prNumber),
    });
    let raw: unknown;
    try {
      raw = JSON.parse(printed);
    } catch {
      throw new ToolFailed("The pull request's state could not be read");
    }
    const pull = object(raw);
    if (typeof pull.state !== "string")
      throw new ToolFailed("The pull request's state could not be read");
    if (pull.state.toLowerCase() !== "open")
      throw new IssueIneligible("The pull request is not open");
    if (!holdLabels.length) return;
    const hold = matchedHoldLabel(pullLabelNames(pull.labels), holdLabels);
    if (hold)
      throw new IssueIneligible(`The pull request has the label ${hold}`);
  }

  async function threadsOf(asked: readonly Thread[], target: PullTarget) {
    if (!asked.length) return [];
    const printed = await call("roundThreadsRead", {
      thread: asked.map(({ threadId }) => threadId),
    });
    const { data } = object(JSON.parse(printed));
    const nodes = list(object(data).nodes);
    return asked.map((thread) =>
      threadOf(
        thread,
        nodes.find(({ id }) => id === thread.threadId),
        repo,
        target,
        holdLabels,
      ),
    );
  }

  /** Undefined when GitHub or gh does not give it. */
  async function given(
    name: GhCallName,
    values: GhCallValues,
  ): Promise<string | undefined> {
    try {
      return await call(name, values);
    } catch (error) {
      if (!(error instanceof ProgramFailed) || limits.signal.aborted)
        throw error;
      return undefined;
    }
  }

  /** A job's log has colors, which gh prints only when it is told to. A gh
   * that is too old to be told prints them anyway. */
  async function jobLog(id: string): Promise<string | undefined> {
    const log = await given("roundJobLogWithEscape", { repo, job: id });
    return log ?? (await given("roundJobLog", { repo, job: id }));
  }

  async function attemptJobs(run: number, attempt: number) {
    const values = { repo, run: String(run), attempt: String(attempt) };
    const pages = await given("roundAttemptJobsPaged", values);
    if (pages !== undefined)
      return list(JSON.parse(pages)).flatMap((page) => list(page.jobs));
    // Keep diagnostics from the first page even when later pages are unavailable.
    const first = await given("roundAttemptJobsFirstPage", values);
    return list(first && object(JSON.parse(first)).jobs);
  }

  /** The log of a job, and of the jobs that failed in the same run: a required
   * check is often a last job that only says that another one failed. A job
   * that the round asks for by itself is not read again. */
  async function runLogs(
    id: string,
    checkName: string,
    asked: ReadonlySet<string>,
  ): Promise<JobLog[]> {
    const own = await jobLog(id);
    const printed = await given("roundJobRead", { repo, job: id });
    const job = object(printed && JSON.parse(printed));
    // Somebody may have run the failed jobs again since.
    const { run_id: run, run_attempt: tried } = job;
    const jobs =
      typeof run === "number" && typeof tried === "number"
        ? await attemptJobs(run, tried)
        : [];
    const others = sampleJobs(
      jobs.filter(
        (one) => one.conclusion === "failure" && !asked.has(String(one.id)),
      ),
    );
    const logs: JobLog[] = [
      {
        log: own,
        ...(others.length ? { name: checkName } : {}),
        failedSteps: failedSteps(job),
      },
    ];
    for (const other of others)
      logs.push({
        log: await jobLog(String(other.id)),
        name: String(other.name),
        failedSteps: failedSteps(other),
      });
    return logs;
  }

  /** What the check says of its failure. A log can be gone, and the check is
   * red all the same. */
  async function logOf(
    { provider, runId, checkName }: FailedCheck,
    asked: ReadonlySet<string>,
  ): Promise<string> {
    if (!/^\d+$/.test(runId)) return "";
    if (provider === "github-actions")
      return logExcerpt(await runLogs(runId, checkName, asked));
    const { output } = object(
      JSON.parse(await call("roundCheckRunRead", { repo, check: runId })),
    );
    const { title, summary, text } = object(output);
    return logExcerpt([
      { log: [title, summary, text].filter(Boolean).join("\n\n") },
    ]);
  }

  async function checkOf(
    check: FailedCheck,
    asked: ReadonlySet<string>,
  ): Promise<FailedCheck> {
    try {
      const log = await logOf(check, asked);
      return log ? { ...check, logExcerpt: log } : check;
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
    let readThreads: Thread[] = [];
    if (threads.length) readThreads = await threadsOf(threads, target);
    else await checkPullState(target);
    const asked = new Set(failedChecks.map(({ runId }) => runId));
    const checks: FailedCheck[] = [];
    for (const check of failedChecks) checks.push(await checkOf(check, asked));
    return {
      pr,
      threads: readThreads,
      failedChecks: checks,
    };
  };
}

/** Read a round once against the hold labels at `target.baseSha`, retrying
 * transient errors and failing fast when GitHub shows the pull held/closed. */
export function readRoundEvidence(
  config: Pick<HostConfig, "gh">,
  repo: string,
  world: (signal: AbortSignal) => Promise<World>,
  target: PullTarget,
  withHolds: <T>(
    repo: string,
    baseSha: string,
    limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
    read: (
      holdLabels: readonly string[],
      remaining: { readonly signal: AbortSignal; readonly timeoutMs: number },
    ) => Promise<T>,
  ) => Promise<T>,
  tries = 3,
  retryMs = 5_000,
) {
  let found: RoundEvidence | undefined;
  return (signal: AbortSignal, timeoutMs: number): Promise<RoundEvidence> =>
    found
      ? Promise.resolve(found)
      : withHolds(
          repo,
          target.baseSha,
          { signal, timeoutMs },
          async (holdLabels, remaining) => {
            const read = roundReader(config, repo, remaining, holdLabels);
            for (let attempt = 1; !found; attempt += 1)
              try {
                found = await read(await world(remaining.signal), target);
              } catch (error) {
                if (hubUnreachable(error)) throw error;
                if (error instanceof IssueIneligible) throw error;
                if (remaining.signal.aborted || attempt === tries)
                  throw new ProgramFailed(
                    `The round could not be read: ${String(error)}`,
                  );
                await pause(retryMs, remaining.signal);
              }
            return found;
          },
        );
}
