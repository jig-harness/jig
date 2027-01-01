/**
 * The level-1 loop's forge over `gh` and `git`, with the person's own
 * credentials. Every `gh` call goes through `ghCall` (its deadline and the
 * forge hold), and the one remote `git` call, the push, carries its own
 * deadline and a lease on the branch's expected head.
 *
 * One read costs two requests: `gh pr view` (GraphQL) for the pull request
 * and its checks, and one GraphQL query for its first 100 review threads; a
 * pull request with more threads, or an answer without the threads, is a
 * failed read, never "no threads". The
 * drive ledger is read and written by the kept ledger client
 * (`../state/ledger-forge.ts`), with its trust and write-race rules.
 */
import { recordAgentComment } from "../../../../shared/review-threads/agent-receipts.ts";
import {
  isRecord,
  valueAt,
} from "../../../../../../../plugin/shared/guards.ts";
import {
  attempt,
  JigError,
} from "../../../../../../../plugin/shared/outcome.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";
import {
  fail,
  printCliErr,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import { ghCall, git } from "../../../../../../../plugin/shared/drive/proc.ts";
import {
  findingWords,
  isForgeDateTime,
  severityOfComment,
} from "../state/decline-ruling.ts";
import { newerClaim } from "../state/ledger.ts";
import { resolveStateDir } from "../state/store.ts";
import {
  forgetSettledLocalLedger,
  recordLocalLedgerEnd,
  recordLocalLedgerStart,
  recoverLocalLedger,
} from "./ledger-recovery.ts";
import {
  readLedgerSnapshot,
  readLogin,
  writeLedger,
} from "../state/ledger-forge.ts";
import type {
  FailedCheck,
  Forge,
  ForgeRead,
  ForgeWrite,
  Mergeable,
  PrView,
  ReviewThread,
} from "./forge.ts";

const GH_TIMEOUT_SEC = 60;
const PUSH_TIMEOUT_SEC = 120;
const FAILED = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "ERROR",
]);

const THREADS_QUERY = `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){reviewThreads(first:100){pageInfo{hasNextPage} nodes{id isResolved path line comments(first:50){totalCount nodes{author{login __typename} body createdAt lastEditedAt editor{login}}}}}}}}`;
const REPLY_MUTATION = `mutation($id:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id,body:$body}){comment{id body}}}`;
const RESOLVE_MUTATION = `mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id}}}`;

type GhAnswer = { ok: true; value: unknown } | { ok: false; reason: string };

/** One `gh` call's JSON answer (`null` for an empty one), or why there is none. */
async function ghJson(args: string[], stdin?: string): Promise<GhAnswer> {
  const r = await ghCall(args, {
    timeoutSec: GH_TIMEOUT_SEC,
    ...(stdin === undefined ? {} : { stdin }),
  });
  const what = `gh ${args.slice(0, 2).join(" ")}`;
  if (r.code !== 0)
    return { ok: false, reason: `${what}: ${r.stderrTail.trim()}` };
  if (r.stdout.trim() === "") return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(r.stdout) as unknown };
  } catch (error) {
    return { ok: false, reason: `${what} answered no JSON: ${String(error)}` };
  }
}

async function ghWrite(args: string[], stdin?: string): Promise<ForgeWrite> {
  const r = await ghJson(args, stdin);
  return r.ok ? { ok: true } : r;
}

/** Mark the reply just stored as the loop's, so that no later reader takes it for the person's. */
function leaveReceipt(answer: unknown): void {
  const reply = valueAt(answer, "data", "addPullRequestReviewThreadReply");
  const id = valueAt(reply, "comment", "id");
  const body = valueAt(reply, "comment", "body");
  const left = attempt("unwritten", "the reply's receipt", () => {
    if (typeof id !== "string" || typeof body !== "string")
      throw new JigError("unwritten", "the answer names no comment");
    recordAgentComment(id, body, { kind: "reply" });
  });
  if (!left.ok)
    printCliErr(
      `drive-local.ts: the reply was posted, but left no receipt (${left.failure.reason}); a later drive may take it for a person's.`,
    );
}

/** One check of the rollup: pending, failed (with its run), or neither. */
function classify(c: Record<string, unknown>): "pending" | FailedCheck | null {
  const name = String(c.name ?? c.context ?? "check").slice(0, 128);
  const outcome = String(c.conclusion ?? c.state ?? "");
  const done = c.status === undefined || c.status === "COMPLETED";
  if (!done || outcome === "PENDING" || outcome === "EXPECTED")
    return "pending";
  if (!FAILED.has(outcome)) return null;
  const url = String(c.detailsUrl ?? c.targetUrl ?? "");
  const run = /\/actions\/runs\/(\d+)/.exec(url)?.[1];
  return {
    checkName: name,
    provider: run === undefined ? "custom" : "github-actions",
    runId: run ?? (name.replace(/[^A-Za-z0-9._-]/g, "-") || "check"),
    runAttempt: 1,
  };
}

const CHECK_STATUS = new Set([
  "COMPLETED",
  "IN_PROGRESS",
  "QUEUED",
  "REQUESTED",
  "WAITING",
  "PENDING",
]);
const CHECK_OUTCOME = new Set([
  ...FAILED,
  "SUCCESS",
  "NEUTRAL",
  "SKIPPED",
  "STALE",
]);
const CONTEXT_STATE = new Set([
  "ERROR",
  "EXPECTED",
  "FAILURE",
  "PENDING",
  "SUCCESS",
]);

function validCheck(c: unknown): c is Record<string, unknown> {
  if (!isRecord(c)) return false;
  if (c.__typename === "CheckRun")
    return (
      typeof c.name === "string" &&
      CHECK_STATUS.has(String(c.status)) &&
      (c.status === "COMPLETED"
        ? CHECK_OUTCOME.has(String(c.conclusion))
        : c.conclusion === "")
    );
  return (
    c.__typename === "StatusContext" &&
    typeof c.context === "string" &&
    CONTEXT_STATE.has(String(c.state))
  );
}

function checksOf(rollup: unknown): {
  failed: FailedCheck[];
  pending: string[];
} | null {
  if (!Array.isArray(rollup) || !rollup.every(validCheck)) return null;
  const failed: FailedCheck[] = [];
  const pending: string[] = [];
  for (const c of rollup) {
    const kind = classify(c);
    if (kind === "pending")
      pending.push(String(c.name ?? c.context ?? "check").slice(0, 128));
    else if (kind !== null) failed.push(kind);
  }
  return { failed, pending };
}

/** The unresolved threads of a threads answer, or why the answer does not hold them all. */
function threadsOf(data: unknown): ReviewThread[] | string {
  if (isRecord(data) && data.errors !== undefined)
    return "the review-threads answer is incomplete";
  const page = (
    data as {
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              nodes?: unknown[];
              pageInfo?: { hasNextPage?: boolean };
            };
          };
        };
      };
    }
  )?.data?.repository?.pullRequest?.reviewThreads;
  if (!Array.isArray(page?.nodes))
    return "the review-threads answer holds no threads";
  if (page.pageInfo?.hasNextPage !== false)
    return "the pull request has more than 100 review threads, which the loop does not page through";
  for (const t of page.nodes) {
    if (
      !isRecord(t) ||
      typeof t.isResolved !== "boolean" ||
      typeof t.id !== "string"
    )
      return "the review-threads answer contains a malformed thread";
    if (t.isResolved) continue;
    if (
      !isRecord(t.comments) ||
      !Array.isArray(t.comments.nodes) ||
      t.comments.nodes.length === 0 ||
      t.comments.totalCount !== t.comments.nodes.length ||
      !t.comments.nodes.every(
        (c) =>
          isRecord(c) &&
          typeof c.body === "string" &&
          isForgeDateTime(c.createdAt) &&
          findingWords(c) !== null,
      )
    )
      return "an unresolved review thread has incomplete or malformed comments";
  }
  return threadNodes(page.nodes);
}

function threadNodes(nodes: unknown[]): ReviewThread[] {
  return nodes.flatMap((t) => {
    if (!isRecord(t) || t.isResolved === true || typeof t.id !== "string")
      return [];
    const comments = isRecord(t.comments) ? t.comments : {};
    const list = Array.isArray(comments.nodes) ? comments.nodes : [];
    return [
      {
        threadId: t.id,
        threadRevision: Math.max(1, Number(comments.totalCount) || list.length),
        ...(typeof t.path === "string" ? { path: t.path } : {}),
        line: typeof t.line === "number" ? t.line : null,
        comments: list.flatMap((c) => {
          const words = findingWords(c);
          if (!isRecord(c) || words === null) return [];
          return [
            {
              author: words.login,
              body: words.body.slice(0, 8192) || "(empty)",
              createdAtMs: parseMs(String(c.createdAt)),
              severity: severityOfComment(words),
              lastEditedAt: words.editedAt,
              editor: words.editor,
            },
          ];
        }),
      },
    ];
  });
}

const STATES = new Set(["OPEN", "CLOSED", "MERGED"]);
const MERGEABLE = new Set(["MERGEABLE", "CONFLICTING", "UNKNOWN"]);

function viewOf(
  view: Record<string, unknown>,
  slug: string,
  pr: number,
  threads: ReviewThread[],
): ForgeRead {
  const checks = checksOf(view.statusCheckRollup);
  if (checks === null)
    return { ok: false, reason: "the check rollup is missing or malformed" };
  const state = String(view.state);
  const mergeable = String(view.mergeable);
  return {
    ok: true,
    view: {
      // An unrecognised state reads as closed: the loop stops rather than acts.
      state: STATES.has(state) ? (state as PrView["state"]) : "CLOSED",
      repo: slug.toLowerCase(),
      number: pr,
      branch: String(view.headRefName),
      headSha: String(view.headRefOid),
      ...(typeof view.baseRefName === "string" && view.baseRefName !== ""
        ? { baseBranch: view.baseRefName }
        : {}),
      baseSha: String(view.baseRefOid),
      mergeable: MERGEABLE.has(mergeable)
        ? (mergeable as Mergeable)
        : "UNKNOWN",
      failedChecks: checks.failed,
      pendingChecks: checks.pending,
      threads,
      ...(typeof view.title === "string" && view.title !== ""
        ? { title: view.title }
        : {}),
    },
  };
}

/** The forge of the repository the current directory belongs to. */
export async function ghForge(): Promise<Forge> {
  const r = await ghCall(
    ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"],
    { timeoutSec: GH_TIMEOUT_SEC },
  );
  if (r.code !== 0)
    fail(1, `drive-local.ts: gh repo view: ${r.stderrTail.trim()}`);
  const slug = r.stdout.trim();
  const [owner = "", name = ""] = slug.split("/");
  const claimFloors = new Map<number, number>();
  let login: string | null | undefined;
  let stateDir: Promise<string> | undefined;
  const state = () => (stateDir ??= resolveStateDir());
  const me = async (): Promise<string | null> => {
    if (login === undefined) {
      const read = await readLogin(GH_TIMEOUT_SEC);
      login = read.ok ? read.value : null;
    }
    return login;
  };

  return {
    async read(pr): Promise<ForgeRead> {
      const view = await ghJson([
        "pr",
        "view",
        String(pr),
        "--json",
        "state,headRefOid,baseRefOid,baseRefName,headRefName,mergeable,statusCheckRollup,title",
      ]);
      if (!view.ok) return view;
      if (!isRecord(view.value))
        return { ok: false, reason: "gh pr view answered no object" };
      const threads = await ghJson([
        "api",
        "graphql",
        "-f",
        `query=${THREADS_QUERY}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `n=${pr}`,
      ]);
      if (!threads.ok) return threads;
      const open = threadsOf(threads.value);
      if (typeof open === "string") return { ok: false, reason: open };
      return viewOf(view.value, slug, pr, open);
    },
    async ledgerGeneration(pr) {
      const self = await me();
      const recovered = await recoverLocalLedger(
        await state(),
        String(pr),
        self,
      );
      if (!recovered.ok) return recovered;
      const snapshot = await readLedgerSnapshot(String(pr), self);
      if (typeof snapshot === "string") return { ok: false, reason: snapshot };
      claimFloors.set(
        pr,
        Math.max(0, ...snapshot.claims.map((claim) => claim.id)),
      );
      return { ok: true, generation: snapshot.maxGeneration };
    },
    async push(workspace, branch, expectedHeadSha) {
      const ref = `refs/heads/${branch}`;
      const r = await git(
        [
          "push",
          `--force-with-lease=${ref}:${expectedHeadSha}`,
          "origin",
          `HEAD:${ref}`,
        ],
        { cwd: workspace, timeoutSec: PUSH_TIMEOUT_SEC },
      );
      return r.code === 0
        ? { ok: true }
        : { ok: false, reason: `git push: ${r.stderrTail.trim()}` };
    },
    async replyToThread(threadId, body) {
      const posted = await ghJson([
        "api",
        "graphql",
        "-f",
        `query=${REPLY_MUTATION}`,
        "-f",
        `id=${threadId}`,
        "-f",
        `body=${body}`,
      ]);
      if (!posted.ok) return posted;
      leaveReceipt(posted.value);
      return { ok: true };
    },
    resolveThread(threadId) {
      return ghWrite([
        "api",
        "graphql",
        "-f",
        `query=${RESOLVE_MUTATION}`,
        "-f",
        `id=${threadId}`,
      ]);
    },
    async writeLedger(pr, ledger) {
      const floor = claimFloors.get(pr);
      if (floor === undefined)
        return {
          ok: false,
          reason: "the drive did not establish its initial ledger position",
        };
      const prId = String(pr);
      const stateDir = await state();
      const ending = ledger.driver.state === "stopped";
      if (ledger.phase === "starting") {
        const recorded = await recordLocalLedgerStart(
          stateDir,
          prId,
          ledger,
          floor,
        );
        if (!recorded.ok) return recorded;
      }
      if (ending) recordLocalLedgerEnd(stateDir, prId, ledger);
      const w = await writeLedger(prId, await me(), (snapshot) => {
        if (newerClaim(snapshot.claims, floor, ledger.driver.clone) !== null)
          return "a newer takeover claim owns the drive ledger";
        const parsed = snapshot.canonical?.parsed;
        if (parsed?.kind === "ledger") {
          const previous = parsed.ledger.driver;
          const same =
            previous.clone === ledger.driver.clone &&
            previous.actor === ledger.driver.actor &&
            previous.started === ledger.driver.started;
          if (
            !same &&
            (previous.state === "running" ||
              snapshot.maxGeneration >= ledger.generation)
          )
            return "another acquisition owns the drive ledger";
        }
        return {
          ...ledger,
          generation: snapshot.maxGeneration + 1,
          driver: {
            ...ledger.driver,
            ...(floor === 0 ? {} : { position: floor }),
          },
        };
      });
      if (w.kind !== "written") return { ok: false, reason: w.reason };
      if (ending) forgetSettledLocalLedger(stateDir, prId, ledger);
      return { ok: true };
    },
  };
}
