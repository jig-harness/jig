#!/usr/bin/env bun
import {
  hasLeaveOpenMarker,
  hasNoOutcomeMarker,
  hasProvisionalMarker,
  LEAVE_OPEN_MARKER,
  LEAVE_OPEN_MARKER_PRODUCER_ENV,
  NO_OUTCOME_MARKER,
  PROVISIONAL_MARKER,
  PROVISIONAL_MARKER_PRODUCER_ENV,
} from "../../shared/reply-markers.ts";
/**
 * Reply IN-THREAD on a review thread, keyed off its GraphQL node id — the SAME
 * id that drives resolve-thread.ts (one id for both actions, per
 * `/jig:resolve-review-comments` § Human threads). Uses addPullRequestReviewThreadReply so the reply
 * always lands inside the thread, never as a detached top-level comment, so
 * the fix/reject rationale stays attached to the finding. Prints the new
 * comment url.
 *
 * Usage: bun reply-to-thread.ts <THREAD_NODE_ID> [--no-outcome] --body-file reply.md
 * Programmatic callers may supply the body on standard input instead.
 * --fix-commit <sha> --failing-test <path>, given together with an accepted
 * outcome, answer a finding an agent opened: the commit must be on the pull
 * request, descend from the one the finding was written on, and change the
 * test, which failed before it. The reply shows both. Every reply leaves a
 * receipt (`agent-receipts.ts`), by which resolve-thread.ts tells it from a
 * person's comment under the same login.
 * File and standard-input bodies are read verbatim; the text never becomes
 * shell source. Outcome validation and the mutation fences apply equally.
 *
 * On Windows, invoke through the runtime (`bun reply-to-thread.ts …`) — a
 * shebang only carries the POSIX direct-execution path.
 */

import { readFileSync } from "node:fs";
import {
  fail,
  printCliErr,
  readStdinAll,
  runMain,
} from "../../../../../plugin/shared/cli.ts";
import { decodeJson, isRecord } from "../../../../../plugin/shared/guards.ts";
import {
  ghCallTimeoutSeconds,
  heldRun,
  run,
  type RunOptions,
  type RunResult,
} from "../../../../../plugin/shared/proc.ts";
import { runSibling } from "../self.ts";
import { traceGhRunner } from "../../../../../plugin/shared/trace.ts";
import { realGhForAuthorizedCall } from "../../shared/review-threads/gh.ts";
import {
  type AgentComment,
  type FixProof,
  recordAgentComment,
} from "../../shared/review-threads/agent-receipts.ts";
import {
  proofRefusal,
  type ThreadPull,
} from "../../shared/review-threads/agent-thread.ts";
import { openingOutcome } from "../../shared/drive/outcome.ts";
import { readThreadPull } from "../../shared/review-threads/resolution-reply.ts";
import {
  assertReplyAdmitted,
  confirmThreadAnswer,
  type DeclineRecheck,
} from "../../shared/review-threads/decline-gate.ts";
import { assertThreadPrOpen } from "../../shared/review-threads/thread-liveness.ts";

/**
 * The reply POST's `gh`: the real binary by absolute path
 * (`realGhForAuthorizedCall`, this skill's `shared/review-threads/gh.ts` chokepoint), the
 * authorized route `guarded-push.ts` established for the push. This script's
 * own checks — the liveness read, the lease fence, the marker rules above —
 * are what authorize the post, so it does not also depend on the request
 * inspection of the pass-guard PATH shims a driver installs on a pass (their
 * size limit and read deadline). Outside a pass the shim directory is unset and
 * this resolves to plain `gh` again.
 */
export const replyGh = traceGhRunner<RunResult, RunOptions>(
  (args, opts) => run([realGhForAuthorizedCall(), ...args], opts),
  ghCallTimeoutSeconds,
  {},
  heldRun,
  true,
);

const OUTCOME_HELP = `reply-to-thread.ts: body must begin with an outcome token.

  **accepted**  the finding is real and you fixed it
  **rejected**  the finding is wrong, already handled, or intended
  **wont-fix**  valid but deliberately declined (triage rubric); no follow-up
  **deferred**  real and obligatory but out of scope; a follow-up issue is filed
  **moot**      no longer applies; the anchored code is gone

Write it as the FIRST token of the first line, bold and lowercase, followed by
whitespace and a concrete reason, e.g.

  **accepted** — added the missing guard; not yet pushed.

The reason is required: a bare token classifies the thread while explaining
nothing, and \`**accepted**oops\` has no token boundary at all. Both would enter
the harvested dataset as a sample with nothing behind it.

These replies are harvested to score the review bot, so the token is a
machine-read contract rather than a formatting habit. For a reply that is
genuinely not an outcome (a clarifying question), pass --no-outcome.`;

/**
 * Enforce the outcome vocabulary at the chokepoint. Every reply must open with
 * exactly one of the bold, lowercase outcome tokens, because replies are
 * HARVESTED to score the review bot: accepted findings are hits, rejected ones
 * candidate false positives, wont-fix ones true positives declined on
 * materiality — and those ratios drive reviewer tuning. A reply whose outcome
 * has to be inferred from prose is dropped from the sample or — worse —
 * misclassified, which teaches the reviewer the wrong lesson.
 *
 * Checked here rather than left to the skill prose because every reply passes
 * through this script, and a convention that is merely documented drifts the
 * moment someone is in a hurry.
 *
 * The whole first-line SHAPE is validated, not just the prefix. A prefix-only
 * check accepts `**accepted**` (a verdict with no rationale) and
 * `**accepted**oops` (no token boundary, so a parser reads the token as
 * `accepted**oops`). Both would enter the harvested dataset as a classified
 * sample with nothing behind it, which is worse than an unclassified one.
 * Subsequent body lines are free form; only the first line is constrained.
 *
 * The bash original spent ~80 lines fighting locale-dependent bracket
 * expressions and multibyte segmentation here. JS strings are UTF-16 with no
 * locale in sight, so the same rules are literal: token, then ASCII space/tab
 * boundary (`[ \t]` — deliberately NOT `\s`, which matches Unicode spaces
 * like U+2003 that the token boundary must not accept), then a reason
 * containing at least one ASCII letter or digit (so a bare em dash is not a
 * reason).
 */
export function validateOutcomeBody(body: string): boolean {
  // A terminal `\r` is a line TERMINATOR, not content. A reply read from a
  // CRLF-encoded file — routine on Windows, which this script now runs on —
  // leaves one at the end of firstLine, and `.` does not match it, so an
  // otherwise valid reply failed validation and exited 2 before posting
  //. Stripped here only; the body
  // sent to GitHub is untouched, which renders identically either way.
  const firstLine = (body.split("\n", 1)[0] ?? "").replace(/\r$/, "");
  const m = firstLine.match(
    /^\*\*(accepted|rejected|wont-fix|deferred|moot)\*\*([ \t]+)(.*)$/,
  );
  if (!m) return false;
  return /[A-Za-z0-9]/.test(m[3] ?? "");
}

/**
 * Refuse to post when this session's drive lease has been taken over.
 *
 * A reply is IRREVERSIBLE. Every drive-STATE mutation is fenced behind
 * the lease, but this script met that fence only afterwards, when the caller
 * recorded the outcome via `drive-state.ts hold` — so a pass whose driver had
 * died, and whose lease a replacement driver had already taken over, still got
 * its `**accepted**` onto the thread first. Two such replies on one thread are
 * not repairable and corrupt the reviewer-scoring sample the outcome
 * vocabulary feeds.
 *
 * ABSENCE of a lease is not a refusal — a resolver outside any drive holds none, and the fence itself makes that call (it exits 0 when
 * there is no git dir for drive state to live in, no lease, a lease that
 * is this session's own, or a foreign one whose owner is gone). Only a lease
 * held by another LIVE session refuses.
 *
 * The fence is `/drive-pr`'s own script, run as a process: `/drive-pr` is the
 * only thing that writes a lease, and its executable, never its file format,
 * answers for one. The harness holds it, so it is never missing; a
 * repository's own copy of `/drive-pr` that lacks it makes the run fail, which
 * refuses. The residual is stated in `/drive-pr`'s `references/post-fence.md`.
 *
 * Deliberately NOT also skipped when the environment names no session. That
 * looked like a free optimisation — the fence answers "allowed" for a runtime
 * it cannot identify, so why spawn — and it is wrong in the direction that
 * matters: a session with no identity provably holds no lease, so a live lease
 * it finds is definitionally another session's, and skipping would exempt
 * exactly the harnesses that cannot be told apart from a second driver in the
 * same tree. See `resolveFenceContext`'s note on tier 3.
 *
 * Anything non-zero fails CLOSED, including a timeout: a fence that could not
 * read its input has verified nothing, and this one guards a mutation with no
 * undo (an unreadable input is a refusal, never a pass). Its stderr is
 * inherited, so the refusal a human has to act on — the holder's pid, the
 * liveness check, the `clear-lease` recovery — arrives verbatim rather than
 * summarised.
 */
export async function assertPostAllowed(
  what = "reply-to-thread.ts (drive lease)",
): Promise<void> {
  const r = await runSibling(
    "drive-pr",
    "assert-post-allowed",
    ["--what", what],
    // Comfortably ABOVE the fence's own inner deadlines — it makes up to two
    // `git` calls, each bounded by `$GIT_CALL_TIMEOUT` (30s default), so a
    // tighter bound here would fire first and replace the fence's specific
    // "git could not say where drive state lives" with this script's vaguer
    // one. Both refuse; only one tells the reader what stalled.
    { timeoutSec: 120, stderr: "inherit" },
  );
  if (r.code === 0) return;
  if (r.timedOut) {
    fail(
      1,
      "reply-to-thread: the drive-lease fence timed out, so whether another session has taken this tree's drive lease is unknown.",
      "Refusing to post rather than assume: a reply cannot be withdrawn once it",
      "is on the thread.",
    );
  }
  // The fence's own exit code, propagated rather than remapped, so `11` still
  // means "another live session holds the lease" everywhere it is read.
  fail(r.code, "reply-to-thread: refusing to post — see the fence above.");
}

interface ReplyOptions {
  requireOutcome: boolean;
  bodyFile?: string;
  commit?: string;
  test?: string;
}

const REPLY_USAGE =
  "usage: reply-to-thread.ts <thread-node-id> [--no-outcome] [--fix-commit <sha> --failing-test <path>] [--body-file <path>] (body must come from stdin or a file)";

function replyTarget(argv: string[]): string {
  const threadId = argv[0] ?? "";
  if (threadId === "")
    fail(2, "usage: reply-to-thread.ts <thread-node-id> [--body-file <path>]");
  return threadId;
}

function bodyFilePath(path: string | undefined): string {
  if (!path || path.startsWith("--")) fail(2, "--body-file requires a path");
  return path;
}

function noOutcomeOption(options: ReplyOptions): void {
  if (!options.requireOutcome) fail(2, REPLY_USAGE);
  options.requireOutcome = false;
}

function bodyFileOption(options: ReplyOptions, path: string | undefined): void {
  if (options.bodyFile !== undefined) fail(2, REPLY_USAGE);
  options.bodyFile = bodyFilePath(path);
}

function proofOption(
  options: ReplyOptions,
  name: "commit" | "test",
  value: string | undefined,
): void {
  if (options[name] !== undefined || !value || value.startsWith("--"))
    fail(2, REPLY_USAGE);
  if (name === "commit" && !/^[0-9a-f]{40}$/.test(value))
    fail(2, "--fix-commit requires the commit's full 40-character SHA");
  options[name] = value;
}

function readReplyOption(
  argv: string[],
  index: number,
  options: ReplyOptions,
): number {
  switch (argv[index]) {
    case "--no-outcome":
      noOutcomeOption(options);
      return index;
    case "--body-file":
      bodyFileOption(options, argv[index + 1]);
      return index + 1;
    case "--fix-commit":
      proofOption(options, "commit", argv[index + 1]);
      return index + 1;
    case "--failing-test":
      proofOption(options, "test", argv[index + 1]);
      return index + 1;
    default:
      fail(2, REPLY_USAGE);
  }
}

function replyOptions(argv: string[]): ReplyOptions {
  const options: ReplyOptions = { requireOutcome: true };
  for (let index = 1; index < argv.length; index++)
    index = readReplyOption(argv, index, options);
  return options;
}

async function readReplyBody(options: ReplyOptions): Promise<string> {
  return options.bodyFile === undefined
    ? await readStdinAll()
    : readFileSync(options.bodyFile, "utf8");
}

function validateReplyBody(body: string, requireOutcome: boolean): void {
  if (body === "") {
    fail(
      2,
      "usage: reply-to-thread.ts <thread-node-id> [--no-outcome] [--body-file <path>] (body was empty)",
    );
  }

  // `--no-outcome` is the deliberate escape hatch for a reply that genuinely
  // is not an outcome — asking the reviewer a clarifying question, for
  // instance. It must be explicit, so a missing token is always a decision
  // and never a slip.
  if (requireOutcome && !validateOutcomeBody(body)) {
    fail(2, OUTCOME_HELP);
  }
}

function validateReplyMarkers(body: string): void {
  // Refuse a body already ending in LEAVE_OPEN_MARKER's trailing-line form
  // unless `triage-thread.ts` is the caller. Applies
  // regardless of `--no-outcome`: the marker's meaning is tied to
  // `--leave-open` semantics, so it is equally an accident on a
  // clarifying-question reply.
  if (
    hasLeaveOpenMarker(body) &&
    process.env[LEAVE_OPEN_MARKER_PRODUCER_ENV] !== "1"
  ) {
    fail(
      2,
      `reply-to-thread.ts: this body's own trailing line already matches LEAVE_OPEN_MARKER ('${LEAVE_OPEN_MARKER}') — refusing to post it.`,
      "Remove that trailing line, or use triage-thread.ts --leave-open instead — the only",
      "sanctioned producer of a reply carrying that marker.",
    );
  }

  // A provisional reply is reversible by a person's comment and skipped by
  // every sweep, so only drive-pr's `provisional-reply.ts`, which checks the
  // autonomy level and records the decision, may post one.
  if (
    hasProvisionalMarker(body) &&
    process.env[PROVISIONAL_MARKER_PRODUCER_ENV] !== "1"
  ) {
    fail(
      2,
      `reply-to-thread.ts: this body's own trailing line matches PROVISIONAL_MARKER ('${PROVISIONAL_MARKER}') — refusing to post it.`,
      "Post a provisional decision with drive-pr's provisional-reply.ts, its only producer.",
    );
  }

  // Same accident-class protection, unconditional: this script is the SOLE
  // producer of NO_OUTCOME_MARKER (appended below, never supplied by a
  // caller), so a body already ending in it has nothing legitimate to mean.
  if (hasNoOutcomeMarker(body)) {
    fail(
      2,
      `reply-to-thread.ts: this body's own trailing line already matches NO_OUTCOME_MARKER ('${NO_OUTCOME_MARKER}') — refusing to post it.`,
      "Remove that trailing line — this script appends it itself when --no-outcome is passed.",
    );
  }
}

/** The answer a reply proves, or undefined for a reply that proves nothing. */
function replyProof(options: ReplyOptions, body: string): FixProof | undefined {
  const { commit, test } = options;
  if (commit === undefined && test === undefined) return undefined;
  if (commit === undefined || test === undefined)
    fail(2, "--fix-commit and --failing-test go together");
  if (!options.requireOutcome || !body.startsWith("**accepted**"))
    fail(2, "--fix-commit and --failing-test need an **accepted** outcome");
  return { commit, test };
}

/** The pull request of a proven answer, once GitHub confirms the proof. */
async function provenPull(
  threadId: string,
  proof: FixProof,
): Promise<ThreadPull> {
  const pull = await readThreadPull("reply-to-thread", threadId);
  const why = await proofRefusal("reply-to-thread", pull, proof);
  if (why !== null) fail(6, `reply-to-thread: refusing to post — ${why}`);
  return pull;
}

const proofLine = (address: string, { commit, test }: FixProof): string =>
  `Fixed in [${commit.slice(0, 10)}](${address}/commit/${commit}). This test failed before it: \`${test}\``;

async function postReply(
  threadId: string,
  postBody: string,
  comment: AgentComment,
  recheck: DeclineRecheck | undefined,
): Promise<number> {
  // The request document is built as JSON and delivered on stdin
  // (`--input -`), never through `gh api -f`/`-F`: `-f body=@-` sends the
  // LITERAL string "@-" (the `@file`/`@-` magic is `-F`-only), and `-F`
  // applies JSON type coercion (a body that's exactly "true"/"null"/an
  // integer would silently become a non-string GraphQL variable).
  // JSON.stringify is the jq-free version of the same guarantee: the body is
  // always a JSON string, verbatim, never shell- or type-evaluated.
  // `--no-outcome` replies carry NO_OUTCOME_MARKER as their own trailing
  // line — the durable evidence `isLeftOpenThread` requires (see that
  // constant's own header, above).
  const request = JSON.stringify({
    query:
      "mutation($threadId:ID!, $body:String!){ addPullRequestReviewThreadReply(input:{ pullRequestReviewThreadId:$threadId, body:$body }){ comment{ url id body } } }",
    variables: { threadId, body: postBody },
  });

  // The liveness read is a network round trip, so it runs BEFORE the lease
  // fence: a fence checked first could go stale while the read is pending (a
  // replacement driver takes the lease), and the superseded session would still
  // post the duplicate reply the fence exists to prevent. The fence is
  // therefore the last check before the irreversible POST (`beforeStart`),
  // after the proof of what the reply is published to. The liveness guard
  // applies to standalone and harness callers alike.
  await assertThreadPrOpen("reply-to-thread", threadId);
  const r = await replyGh(
    [
      "api",
      "graphql",
      "--input",
      "-",
      "-q",
      ".data.addPullRequestReviewThreadReply.comment | .url, ({id, body} | tojson)",
    ],
    {
      stdin: request,
      stderr: "inherit",
      beforeStart: async () => {
        await recheck?.();
        await assertPostAllowed();
      },
    },
  );
  if (r.timedOut) {
    fail(
      1,
      "reply-to-thread: gh api graphql killed by the GH_CALL_TIMEOUT deadline",
    );
  }
  if (r.code !== 0) return r.code;
  const [url = "", stored = ""] = r.stdout.split("\n");
  process.stdout.write(`${url}\n`);
  recordPosted("reply-to-thread", url, stored, comment);
  const outcome = openingOutcome(postBody);
  if (url !== "" && (outcome === "rejected" || outcome === "wont-fix"))
    await confirmThreadAnswer("reply-to-thread", threadId, outcome);
  return 0;
}

/** Leave the receipt GitHub's answer allows, or say why there is none. */
function leaveReceipt(stored: string, comment: AgentComment): string | null {
  try {
    const { id, body } = decodeJson(stored, isRecord, "the posted comment");
    if (typeof id !== "string" || typeof body !== "string")
      return "GitHub's answer names no comment ID and text";
    recordAgentComment(id, body, comment);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Record a comment that is already on the pull request. A missing receipt only
 * leaves the thread to a person, so it is said and never fails the post: a
 * caller that saw a failure would post a second time.
 */
export function recordPosted(
  label: string,
  url: string,
  stored: string,
  comment: AgentComment,
): void {
  const why = leaveReceipt(stored, comment);
  if (why !== null)
    printCliErr(
      `${label}: posted ${url}, but left no receipt for it (${why}). Do not post it again; if only this login writes in the thread, a person resolves it.`,
    );
}

export async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const threadId = replyTarget(argv);
  const options = replyOptions(argv);
  const body = await readReplyBody(options);
  validateReplyBody(body, options.requireOutcome);
  validateReplyMarkers(body);
  const recheck = await assertReplyAdmitted(
    "reply-to-thread",
    threadId,
    openingOutcome(body),
  );
  const proof = replyProof(options, body);
  if (proof !== undefined) {
    const { address } = await provenPull(threadId, proof);
    return postReply(
      threadId,
      `${body.trimEnd()}\n\n${proofLine(address, proof)}`,
      { kind: "answer", ...proof },
      recheck,
    );
  }
  return postReply(
    threadId,
    options.requireOutcome ? body : `${body}\n\n${NO_OUTCOME_MARKER}`,
    { kind: "reply" },
    recheck,
  );
}

// Guarded so the test suite can import validateOutcomeBody without spawning
// the CLI.
if (import.meta.main) runMain("reply-to-thread", main);
