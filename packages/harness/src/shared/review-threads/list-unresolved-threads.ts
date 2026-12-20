/**
 * List UNRESOLVED review threads on a PR as NDJSON — one thread per line.
 *
 * Each line: { threadId, confirmedHumanStarted, startedByBot, path, line, startLine,
 *               diffSide, startDiffSide, isResolved, isOutdated, url,
 *               commentsTruncated, comments:[{author,authorAssociation,body,url}] }
 *   - confirmedHumanStarted → whether the thread's OPENING comment is
 *     CONFIRMED human-authored (`__typename === 'User'`). Independent of
 *     `--bots-only`, which only decides INCLUSION in this stream — a
 *     consumer enforcing a policy scoped to human-started threads
 *     (`--leave-open`'s marker exemption) needs this per-thread, not the
 *     stream-level filter. Deliberately NOT the inverse of "bot-started": fails
 *     CLOSED toward `false` on an absent comment, a `null` author, or a
 *     missing/malformed `__typename` alike, so an unreadable opening comment is
 *     never read as "confirmed human" (a first cut computed this as
 *     `__typename !== 'Bot'`, which resolves every one of those unreadable
 *     shapes to `true`). Never redacted, even under `--include-resolved`'s
 *     `historyOnly` mode: it names WHO opened the thread, not a reply-capable
 *     handle.
 *   - startLine → the first line of a MULTI-line comment's range, `null` for
 *     a single-line one (GitHub's own convention: populated only when it
 *     differs from `line`). `line` alone names only the range's endpoint.
 *   - diffSide → GitHub's own `LEFT`/`RIGHT` (or `null` for a thread with no
 *     diff anchor, e.g. a PR-level comment). `line`/`startLine` on a `LEFT`
 *     thread number the PRE-image (the base side of the hunk), not HEAD — a
 *     consumer that blames those numbers against HEAD regardless (drive-pr's
 *     self-inflicted.ts) would blame unrelated current content and could
 *     confidently mislabel it `true`/`false` instead of `null`. Distinct
 *     from `isOutdated`, which only flags a hunk invalidated by a LATER push —
 *     a same-push LEFT-side anchor is not outdated at all.
 *   - startDiffSide → the side of `startLine`, which GitHub allows to differ
 *     from `diffSide` (the side of `line`, the range's END) on a multi-line
 *     comment whose range straddles a hunk boundary. `diffSide` alone
 *     describes only the endpoint, so a consumer blaming the full
 *     `startLine..line` span against HEAD on `diffSide === 'RIGHT'` alone
 *     would blame LEFT-numbered lines in that span against the wrong content.
 *   - isResolved → always false in the default stream (unresolved-only); the
 *     field is meaningful only under --include-resolved, below.
 *   - comments[].url → the INDIVIDUAL comment's permalink, distinct from the
 *     top-level `url` (always the thread's first comment). A consumer that
 *     re-holds based on "the last qualifying reply" (drive-pr's
 *     reconcile-replied-threads.ts) needs to tell "the SAME reply I saw last
 *     time" from "a newer one that happens to share the same outcome word" —
 *     the comment url is the cheap, already-fetched identifier for that,
 *     since GraphQL returns it per comment node regardless.
 *   - threadId → GraphQL node id; the SINGLE key for BOTH reply-to-thread.ts and
 *     resolve-thread.ts (per `/jig:resolve-review-comments` § Human threads)
 *   - comments → the thread's replies (finding + any back-and-forth) for the
 *     address/reject call. Capped at 100 and NOT paginated, so a very long
 *     thread can omit its most recent replies — including an outcome already
 *     posted. `commentsTruncated` is true exactly then; do not act automatically
 *     on a truncated thread, because the reply you would be responding to may
 *     not be the last one.
 *   - codeScanning → present only on a CODE-SCANNING thread: one GitHub
 *     opened for a code scanning alert (CodeQL, SonarQube Cloud, any tool that
 *     uploads to GitHub code scanning), recognised by its opening comment's
 *     author and its details link to an alert of this repository
 *     (`./code-scanning.ts`). Carries the alert's `number`, `state` (on
 *     this pull request; `null`, with `stateUnknown` saying why, when that
 *     cannot be established), `tool`, `rule`, `severity` and `category`, read
 *     from the alert itself because the comment states neither. An alert that could not be read (a token
 *     without access to code scanning, say) carries `unreadable` with the
 *     reason and `unknown` severity, and still lists: the thread is open work
 *     either way. Only an unresolved thread is looked up, and none under
 *     `--no-alerts`.
 *   - authorAssociation is GitHub's description of the author's relationship
 *     to the repository. --verify-authors adds the separate author trust
 *     decision for consumers that rely on a comment for authorization.
 *
 * Usage: bun list-unresolved-threads.ts [PR_NUMBER] [--bots-only] [--include-resolved] [--resolved-summary] [--raw-bodies] [--no-alerts] [--verify-authors]
 *   PR_NUMBER   defaults to the PR for the current branch.
 *   --bots-only keeps only threads STARTED by a bot (any GitHub App — CodeRabbit,
 *               Codex, Greptile, a github-actions[bot] shadow reviewer all have
 *               author __typename "Bot"; humans are "User"). Use this for the
 *               `--bots-only` continuous-mode stop condition so intentionally-open
 *               human threads (see SKILL Human threads) don't stop it converging.
 *   --include-resolved also emits RESOLVED threads with full comment bodies,
 *               each line carrying `isResolved`. Combined with --bots-only (or
 *               RRC_BOTS_ONLY), a HUMAN thread — resolved or not — is emitted
 *               as read-only history with `threadId: null`, both `url` fields
 *               nulled, and `redacted: true`.
 *   --resolved-summary includes RESOLVED threads as compact index records
 *               (`resolvedSummary: true`, thread key, file anchor, outcome,
 *               markers, human participation, one-line previews) without full
 *               historical comment bodies; unresolved threads stay full.
 *               NEVER pass `--include-resolved` or `--resolved-summary` on a
 *               counting path (`await-round.ts` / `converge.ts` measure open
 *               work by line count).
 *   --raw-bodies disables stripping of collapsible bot walkthrough and
 *               duplicated AI-agent prompt blocks on bot comments.
 *   --no-alerts leaves out `codeScanning`, sparing one alert read per
 *               code-scanning thread. For the counting paths, which poll this
 *               script and read only its line count.
 *
 * Environment (set by converge.ts; both narrow, never widen):
 *   RRC_TARGET_PR  the PR the run is about. Refuses (exit 2) when the PR
 *                  resolved here is a different one — see the guard below.
 *   RRC_BOTS_ONLY  non-empty forces --bots-only on, whatever argv says.
 *
 * Count still-open threads:
 *   bun list-unresolved-threads.ts --bots-only | wc -l
 *
 * Single-shot query, NOT a poller. The loop stop condition lives in
 * await-round.ts, which also distinguishes "zero threads" from "reviewer has not
 * posted yet" — a raw count from this script cannot tell those apart.
 */

import {
  repositoryAuthorTrust,
  verifyGitHubComments,
} from "../trusted-authors.ts";
import {
  printCliErr,
  writeCliStdout,
} from "../../../../../plugin/shared/cli.ts";
import { attachedTreePr } from "../../../../../plugin/shared/proc.ts";
import { codeScanningOf } from "./code-scanning.ts";
import { ghOrExit, repoViewOrExit } from "./gh.ts";
import { formatThreadLine } from "./thread-compact.ts";

interface ThreadCommentNode {
  url?: string;
  author?: { login?: string; __typename?: string } | null;
  authorAssociation?: string;
  body?: string;
}

interface ThreadNode {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  // The first line of a MULTI-line comment's range; `null` for a single-line
  // one (GitHub's own convention — `startLine` is populated only when it
  // differs from `line`). Consumers that blame `line` alone to decide who
  // wrote it (drive-pr's self-inflicted.ts) would otherwise judge only the
  // range's endpoint and miss PR-authored lines earlier in the same comment.
  startLine: number | null;
  // `LEFT` | `RIGHT` | `null` (a PR-level comment, or a resolved thread
  // GitHub no longer anchors to a diff side). See the header.
  diffSide: string | null;
  // The side of `startLine`, independently of `diffSide` (the side of the
  // range's END, `line`). GitHub lets these differ on a multi-line comment
  // whose range straddles a hunk boundary, so a LEFT-to-RIGHT range is not
  // fully described by `diffSide` alone — a consumer that blames the whole
  // `startLine..line` span against HEAD using only `diffSide` would blame the
  // LEFT-numbered lines against the wrong content.
  startDiffSide: string | null;
  comments: {
    pageInfo: { hasNextPage: boolean };
    nodes: ThreadCommentNode[];
  };
}

/**
 * Strip review-comment ids out of a redacted record's prose. `#discussion_r123`
 * is a REST reply handle, so it must not survive in a stream whose whole point
 * is that nothing in it can be posted with.
 */
const redactReplyIds = (body: string | null | undefined): string | null =>
  body == null
    ? null
    : body.replace(/#discussion_r\d+/g, "#discussion_r[redacted]");

const gh = (
  args: string[],
  opts?: { deadlineFactor?: number },
): Promise<string> => ghOrExit("list-unresolved-threads", args, opts);

// The command entry in the skill's scripts calls this module: importing it
// spawns nothing and prints nothing.
const FLAGS = [
  "--bots-only",
  "--include-resolved",
  "--resolved-summary",
  "--raw-bodies",
  "--no-alerts",
  "--verify-authors",
] as const;

/** The PR argument and the flags given, or `null` after an unknown flag. */
function parseArgs(args: string[]): { pr: string; flags: Set<string> } | null {
  let pr = "";
  const flags = new Set<string>();
  for (const a of args) {
    if ((FLAGS as readonly string[]).includes(a)) flags.add(a);
    else if (a.startsWith("--")) {
      printCliErr(`unknown flag: ${a}`);
      return null;
    } else pr = a;
  }
  return { pr, flags };
}

/**
 * The current branch's pull request, or, on a detached tree a drive attached,
 * the one its record names: such a tree has no branch for `gh` to read.
 */
async function currentPr(): Promise<string> {
  return (
    (await attachedTreePr()) ||
    (await gh(["pr", "view", "--json", "number", "-q", ".number"])).trim()
  );
}

/** What a run lists, and how each thread is rendered. */
interface Listing {
  owner: string;
  repo: string;
  pr: string;
  botsOnly: boolean;
  includeResolved: boolean;
  resolvedSummary: boolean;
  rawBodies: boolean;
  readAlerts: boolean;
  trusted: ReturnType<typeof repositoryAuthorTrust> | null;
}

/** A page's threads, or `null` once the reason it cannot be read is printed. */
function threadsOf(
  page: unknown,
  { owner, repo, pr }: Pick<Listing, "owner" | "repo" | "pr">,
): ThreadNode[] | null {
  const shaped = page as {
    data?: {
      repository?: {
        pullRequest?: { reviewThreads?: { nodes?: ThreadNode[] } } | null;
      } | null;
    };
  };
  // A PR that does not exist in the RESOLVED repository is not "a PR with no
  // open threads". GraphQL answers a bad number — or a good number against a
  // repository `$GH_REPO` / `gh repo set-default` pointed somewhere else —
  // with a valid response carrying `pullRequest: null`, and the optional
  // chain turned that into an empty thread list and exit 0.
  //
  // Zero threads is the CONVERGENCE signal for everything downstream — the
  // `--bots-only` stop condition, drive-status's thread count — so silently
  // emitting it for a PR nobody could read is the single worst answer this
  // script can give: it reports a finished review of a pull request it never
  // looked at. Refuse loudly instead.
  if (shaped?.data?.repository == null) {
    printCliErr(
      `list-unresolved-threads: repository ${owner}/${repo} could not be read — refusing to report zero threads`,
    );
    return null;
  }
  if (shaped.data.repository.pullRequest == null) {
    printCliErr(
      `list-unresolved-threads: PR #${pr} does not exist in ${owner}/${repo} — refusing to report zero threads.`,
    );
    printCliErr(
      "Check the number, and check that $GH_REPO / `gh repo set-default` agree with the repository the PR actually lives in.",
    );
    return null;
  }
  return shaped.data.repository.pullRequest.reviewThreads?.nodes ?? [];
}

/** The output line for a thread, or `null` when the listing leaves it out. */
async function threadLine(
  t: ThreadNode,
  listing: Listing,
): Promise<string | null> {
  const { owner, repo, pr, botsOnly, includeResolved } = listing;
  const { resolvedSummary, rawBodies, readAlerts, trusted } = listing;
  // Default stream is unresolved-only — every counting consumer depends on
  // that. `--include-resolved` widens it for the reversal check, which
  // needs the prior round's outcome reply and can find it nowhere else.
  // Fail CLOSED on a non-boolean `isResolved`: only an explicit `false`
  // means open, so a malformed node can never inflate the open-work count.
  if (!includeResolved && t.isResolved !== false) return null;
  const startedByBot = t.comments.nodes[0]?.author?.__typename === "Bot";
  // Deliberately NOT the same expression as `startedByBot` above: that
  // boolean is `=== 'Bot'`, which quietly resolves an ABSENT comment, a
  // `null` author, or a missing/malformed `__typename` to `false` — read
  // by a consumer as "confirmed human" when it is actually "cannot tell".
  // `--bots-only`'s own inclusion decision (`historyOnly` below) wants
  // exactly that lenient direction — treat "cannot tell" as possibly
  // human, so an ambiguous thread is excluded from an actionable
  // bots-only stream rather than risk exposing a real human thread to
  // one. A consumer gating a HUMAN-only privilege (`--leave-open`'s
  // marker exemption, `isThreadTriaged`/`isLeftOpenThread`) needs the
  // opposite direction: fail closed toward NOT granting it, i.e. require
  // explicit confirmation of a `'User'` typename, treating anything else
  // — bot, absent, malformed — as "not confirmed human" (an input that
  // cannot be read never counts as a pass). One boolean cannot fail closed
  // for both consumers at once, so this is a second, independent field,
  // never a rename of the first.
  const confirmedHumanStarted =
    t.comments.nodes[0]?.author?.__typename === "User";
  // `--bots-only` exists so a pass is never handed an ACTIONABLE human
  // thread id. A RESOLVED thread is not actionable work — it is history —
  // and dropping it here silently blinded the reversal check to exactly
  // the case it matters most for: a bot finding reversing an accepted
  // HUMAN outcome, under the continuous `--bots-only` flow where
  // converge.ts exports RRC_BOTS_ONLY=1. So a resolved human thread passes
  // through as read-only history, with every reply-capable handle REDACTED:
  // the reversal check needs the outcome text and the construct (path,
  // line, bodies, authorAssociation), never anything it could post with.
  // That means the GraphQL id AND both `url` fields — a comment permalink
  // carries the numeric review-comment id in its `#discussion_r…` fragment,
  // which the REST replies endpoint accepts, so nulling the id alone left
  // the record actionable. Under --include-resolved a human thread is
  // history whatever its resolved state: a human may deliberately leave an
  // acted-on thread open (SKILL "Human threads"), and that thread can carry
  // the prior trusted outcome the reversal check needs — dropping it let a
  // bot finding reverse a human decision undetected. It is safe precisely
  // because `historyOnly` redacts every reply-capable handle below, so
  // nothing about it is actionable either way.
  const historyOnly = botsOnly && !startedByBot;
  if (historyOnly && !includeResolved) return null;
  const codeScanning = await codeScanningOf(t, owner, repo, pr, readAlerts);
  const comments =
    trusted === null
      ? t.comments.nodes
      : await verifyGitHubComments(
          t.comments.nodes,
          trusted,
          (c) => c.author != null,
        );
  return `${formatThreadLine({
    threadId: historyOnly ? null : t.id,
    url: historyOnly ? null : (t.comments.nodes[0]?.url ?? null),
    isResolved: t.isResolved !== false,
    path: t.path,
    line: t.line,
    startLine: t.startLine,
    diffSide: t.diffSide,
    startDiffSide: t.startDiffSide,
    isOutdated: t.isOutdated,
    commentsTruncated: t.comments.pageInfo.hasNextPage,
    comments,
    historyOnly,
    confirmedHumanStarted,
    startedByBot,
    resolvedSummary,
    rawBodies,
    codeScanning,
    redactBody: redactReplyIds,
  })}\n`;
}

/**
 * The pull request the run lists: the argument's, or the current one. `null`
 * once the reason it cannot be listed is printed.
 */
async function targetPr(named: string): Promise<string | null> {
  const pr = named === "" ? await currentPr() : named;

  // $RRC_TARGET_PR and $RRC_BOTS_ONLY are converge.ts's out-of-band statement of
  // which PR the run is about and whether the pass is scoped to bot threads.
  // This script is the chokepoint that makes both assertions rather than
  // inferences: a threadId is obtainable nowhere else, and reply-to-thread.ts
  // and resolve-thread.ts both require one, so a pass that cannot enumerate a
  // PR cannot touch it either.
  //
  // converge.ts's own argv tests cannot decide either question — they inspect an
  // opaque pass command, where `codex exec "/resolve-review-comments 999"
  // --label 123` satisfies the delimited-token test for 123 while targeting 999,
  // and `... do not use --bots-only` satisfies the scope test while asking for
  // the opposite. A dedicated non-prompt
  // channel sidesteps that, exactly as $DRIVE_PR_TARGET does for drive-pr.
  const target = process.env.RRC_TARGET_PR ?? "";
  if (target !== "" && target !== pr) {
    printCliErr(
      `list-unresolved-threads: the run is working PR #${target}, but this pass resolved PR #${pr}.`,
    );
    printCliErr(
      "Enumerating here would hand the pass thread ids on a different pull request.",
    );
    return null;
  }
  // `gh -F` gives a leading `@` file-reference semantics — `-F pr=@some/path`
  // makes gh READ that file and send its contents as the value. `pr` reaches the
  // `-F` below, so it is constrained to what a PR number can be before it gets
  // there rather than after. `resolve-thread.ts`
  // passes its id through `-f`, which is literal, so it needs no counterpart.
  if (!/^[0-9]+$/.test(pr)) {
    printCliErr(`list-unresolved-threads: PR must be a number (got '${pr}')`);
    return null;
  }
  return pr;
}

/** Prints each listed thread of the pages; 1 on a page that cannot be read. */
async function printThreads(
  pages: readonly unknown[],
  listing: Listing,
): Promise<number> {
  for (const page of pages) {
    const nodes = threadsOf(page, listing);
    if (nodes === null) return 1;
    for (const t of nodes) {
      const line = await threadLine(t, listing);
      if (line !== null) writeCliStdout(line);
    }
  }
  return 0;
}

export function executeListUnresolvedThreads(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  return main(argv);
}

async function main(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const parsed = parseArgs([...argv]);
  if (parsed === null) return 2;
  const pr = await targetPr(parsed.pr);
  if (pr === null) return 2;
  // Widening the scope the run is counting is what lets a pass resolve human
  // threads await-round.ts deliberately excluded, so the env var only ever
  // narrows: it turns the filter ON and can never turn an explicit --bots-only
  // off.
  const botsOnly =
    parsed.flags.has("--bots-only") || (process.env.RRC_BOTS_ONLY ?? "") !== "";
  const resolvedSummary = parsed.flags.has("--resolved-summary");
  const includeResolved =
    parsed.flags.has("--include-resolved") || resolvedSummary;
  const rawBodies = parsed.flags.has("--raw-bodies");
  const readAlerts = !parsed.flags.has("--no-alerts");

  const repoLine = (
    await repoViewOrExit("list-unresolved-threads", [
      "--json",
      "owner,name",
      "-q",
      '.owner.login + " " + .name',
    ])
  ).trim();
  const [owner = "", repo = ""] = repoLine.split(" ");
  const trusted = parsed.flags.has("--verify-authors")
    ? repositoryAuthorTrust(`${owner}/${repo}`)
    : null;

  // gh auto-paginates a GraphQL query that declares $endCursor + returns pageInfo;
  // `--slurp` collects the per-page documents into one JSON array, so no manual
  // cursor loop is needed and no concatenated-document parsing either. The
  // thread's FIRST comment author decides bot-vs-human (that's who opened it).
  const pagesRaw = await gh(
    [
      "api",
      "graphql",
      "--paginate",
      "--slurp",
      "-f",
      `owner=${owner}`,
      "-f",
      `repo=${repo}`,
      "-F",
      `pr=${pr}`,
      "-f",
      `query=
  query($owner:String!, $repo:String!, $pr:Int!, $endCursor:String){
    repository(owner:$owner, name:$repo){
      pullRequest(number:$pr){
        reviewThreads(first:100, after:$endCursor){
          pageInfo{ hasNextPage endCursor }
          nodes{
            id isResolved isOutdated path line startLine diffSide startDiffSide
            comments(first:100){ pageInfo{ hasNextPage } nodes{ url author{ login __typename } authorAssociation viewerDidAuthor body } }
          }
        }
      }
    }
  }`,
    ],
    // The one paginating call here: N requests inside one `gh` process, so it
    // gets N requests' worth of deadline rather than one's.
    { deadlineFactor: 4 },
  );

  let pages: unknown;
  try {
    pages = JSON.parse(pagesRaw);
  } catch {
    printCliErr("list-unresolved-threads: gh returned unparsable JSON");
    return 1;
  }
  const listing: Listing = {
    owner,
    repo,
    pr,
    botsOnly,
    includeResolved,
    resolvedSummary,
    rawBodies,
    readAlerts,
    trusted,
  };
  return printThreads(Array.isArray(pages) ? pages : [pages], listing);
}
