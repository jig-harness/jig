/**
 * The round tasks' one entry point: a work-order frame in, a `*.proposed` or
 * `worker.refused` reply frame out, with the worker exit code of the
 * protocol's exit-code table. Every scheduler calls this same code: the
 * level-1 local loop (`../local/loop.ts`) builds the frame itself, and a
 * dispatcher hands it the frame it received.
 *
 * The task checks the order against its workspace (the head it names, the
 * deadline, the snapshot's digest), runs the task's procedure through the
 * injected agent runner, and reads the proposal from what the procedure left:
 * the commits on top of `headSha` become a `patch` artifact, a review round's
 * replies a `review-reply` artifact, and a short `evidence` artifact names
 * the resulting head. It never pushes, posts or resolves.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { join } from "node:path";
import {
  type OrderKind,
  type RefusalCode,
  type RoundOrder,
  type UsageMetrics,
  WORKER_EXIT,
} from "./orders.ts";
import { unconcludedGitOpMarker } from "../../../../../../../plugin/shared/drive/proc.ts";
import { propose } from "./propose.ts";
import {
  clipReason,
  REFUSAL_REASON_MAX,
  refuse,
  type RoundTaskResult,
} from "./reply.ts";
import { readOrder } from "./validate.ts";
import {
  abortMerge,
  gitOut,
  hasCommit,
  headOf,
  mergeBase,
  mergeInProgress,
  resetTo,
  sha256Digest,
} from "./workspace.ts";

/** What the task's procedure is asked to do. */
export interface AgentRequest {
  kind: OrderKind;
  order: RoundOrder;
  workspace: string;
  /** The order's output directory, absolute. */
  outDir: string;
  snapshotPath: string;
}

/** What the procedure reports back. */
export interface AgentRun {
  /** Whether the procedure finished: a failed or timed-out run proposes nothing. */
  ok: boolean;
  summary: string;
  /** The procedure's exit code, when it ran as a process. */
  exitCode?: number;
  /** Whether the procedure was stopped at the order's deadline. */
  timedOut?: boolean;
  /** The tail of what the procedure printed on stderr. */
  stderrTail?: string;
  /** Whether the procedure's local verification passed. */
  checksPassed: boolean;
  inputTokens?: number;
  outputTokens?: number;
  provider?: string;
}

export type AgentRunner = (req: AgentRequest) => Promise<AgentRun>;

export type { RoundTaskResult } from "./reply.ts";

export interface RoundTaskDeps {
  agent: AgentRunner;
  signal?: AbortSignal;
  /** The directory every order's relative `execution.outputDir` is under. */
  outputRoot: string;
  nowMs: () => number;
}

function verifiedSnapshot(order: RoundOrder): {
  bytes?: Buffer;
  fault?: string;
} {
  const snap = order.payload.snapshot;
  if (snap.mode !== "file-ref") return {};
  let bytes: Buffer;
  try {
    bytes = readFileSync(snap.snapshotRef);
  } catch {
    return { fault: `the snapshot ${snap.snapshotRef} does not read` };
  }
  return sha256Digest(bytes) === snap.snapshotDigest
    ? { bytes }
    : { fault: "the snapshot's digest does not match the order" };
}

function snapshotThreads(bytes: Buffer | undefined) {
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(bytes?.toString("utf8") ?? "");
  } catch (error) {
    swallow(error, "snapshot thread assignment is unreadable");
    return null;
  }
  if (!isRecord(snapshot) || !Array.isArray(snapshot.threads)) return null;
  const threads = [];
  const seen = new Set<string>();
  for (const t of snapshot.threads) {
    if (
      !isRecord(t) ||
      typeof t.threadId !== "string" ||
      typeof t.threadRevision !== "number" ||
      !Number.isSafeInteger(t.threadRevision) ||
      t.threadRevision < 1 ||
      seen.has(t.threadId)
    )
      return null;
    seen.add(t.threadId);
    threads.push({ threadId: t.threadId, threadRevision: t.threadRevision });
  }
  return threads;
}

/** Run one round task for an untrusted frame. */
export async function runRoundTask(
  frame: unknown,
  deps: RoundTaskDeps,
): Promise<RoundTaskResult> {
  const read = readOrder(frame);
  if (!read.ok)
    return {
      exit:
        read.code === "version-incompatible"
          ? WORKER_EXIT.versionIncompatible
          : WORKER_EXIT.invalidRequest,
      reply: null,
      error: `${read.code}: ${read.reason}`,
    };
  try {
    return await runOrder(read.order, deps);
  } catch (error) {
    return {
      exit: WORKER_EXIT.internalDefect,
      reply: null,
      error: `internal-defect: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function runOrder(
  order: RoundOrder,
  deps: RoundTaskDeps,
): Promise<RoundTaskResult> {
  const p = order.payload;
  const workspace = p.execution.workspaceRef;
  if (deps.nowMs() >= p.execution.deadlineAtMs)
    return refuse(order, "deadline-passed", "the order's deadline has passed");
  const snapshot = verifiedSnapshot(order);
  if (snapshot.fault !== undefined)
    return refuse(order, "digest-mismatch", snapshot.fault);
  if (
    order.kind === "review.respond" &&
    order.payload.threadsInSnapshot === true
  ) {
    const threads = snapshotThreads(snapshot.bytes);
    if (threads === null)
      return refuse(
        order,
        "proposal-mismatch",
        "the verified snapshot has no valid thread assignment",
      );
    order = { ...order, payload: { ...order.payload, threads } };
  }
  const head = await headOf(workspace);
  if (head !== p.headSha)
    return refuse(
      order,
      "stale-revision",
      `the workspace is at ${head ?? "an unreadable head"}, not the order's ${p.headSha}`,
    );
  const operations = await unconcludedGitOpMarker(120, { cwd: workspace });
  const status = await gitOut(workspace, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  const index = await gitOut(workspace, ["ls-files", "-v", "-z"]);
  if (
    !operations.ok ||
    operations.marker !== null ||
    status !== "" ||
    index === null ||
    index.split("\0").some((entry) => /^[a-zS] /.test(entry))
  )
    return refuse(
      order,
      "stale-revision",
      "the workspace must be readable and clean before running a round task",
    );
  const outDir = join(deps.outputRoot, p.execution.outputDir);
  mkdirSync(outDir, { recursive: true });
  const startedAtMs = deps.nowMs();
  const run = await runProcedure(order, workspace, outDir, deps);
  if ("refusal" in run) return refuse(order, run.code, run.refusal);
  const usage = usageOf(order, run.agent, startedAtMs, deps.nowMs());
  const proposed = await propose(order, workspace, outDir, run.agent, usage);
  return noteStayingCommit(order, workspace, proposed);
}

async function noteStayingCommit(
  order: RoundOrder,
  workspace: string,
  proposed: RoundTaskResult,
): Promise<RoundTaskResult> {
  if (proposed.reply?.kind !== "worker.refused") return proposed;
  const refusedHead = await headOf(workspace);
  if (refusedHead === null || refusedHead === order.payload.headSha)
    return proposed;
  const note = `commit ${refusedHead} stays in this checkout (git show ${refusedHead}); the next start needs a clean checkout at the pull request's head ${order.payload.headSha}; first save your work here, also ignored files, as changing commits can overwrite them`;
  const suffix = `; ${note}`;
  const budget = REFUSAL_REASON_MAX - Array.from(suffix).length;
  const reason =
    budget > 0
      ? `${clipReason(proposed.reply.payload.reason, budget)}${suffix}`
      : note;
  return refuse(order, proposed.reply.payload.code, reason);
}

type Refusal = { refusal: string; code: RefusalCode };
type Procedure = { agent: AgentRun } | Refusal;

const mismatch = (refusal: string): Refusal => ({
  refusal,
  code: "proposal-mismatch",
});

/** A conflict round's base merge: `null` when it stopped on conflicts for the procedure to resolve. */
async function startBaseMerge(
  workspace: string,
  baseSha: string,
): Promise<Procedure | null> {
  if (!(await hasCommit(workspace, baseSha)))
    return {
      code: "stale-revision",
      refusal: `the workspace does not hold the base commit ${baseSha}: fetch the pull request's base branch into it`,
    };
  const merged = await mergeBase(workspace, baseSha);
  if (merged.outcome === "failed")
    return mismatch(
      `the base merge failed before any conflict: ${merged.detail}`,
    );
  if (merged.outcome === "stopped") return null;
  return {
    agent: {
      ok: true,
      summary: "The base merged without conflicts.",
      checksPassed: false,
    },
  };
}

/** Why a procedure's run proposes nothing, or `null` when its result stands. */
function failedRun(
  agent: AgentRun,
  order: RoundOrder,
  nowMs: number,
): Refusal | null {
  if (agent.timedOut === true || nowMs >= order.payload.execution.deadlineAtMs)
    return {
      code: "deadline-passed",
      refusal: "the procedure ran past the order's deadline",
    };
  if (agent.ok) return null;
  const tail = (agent.stderrTail ?? "").trim();
  return mismatch(
    `the procedure failed (exit ${agent.exitCode ?? "unknown"})${tail === "" ? "" : `: ${tail}`}`,
  );
}

async function runProcedure(
  order: RoundOrder,
  workspace: string,
  outDir: string,
  deps: RoundTaskDeps,
): Promise<Procedure> {
  const req: AgentRequest = {
    kind: order.kind,
    order,
    workspace,
    outDir,
    snapshotPath: order.payload.snapshot.snapshotRef,
  };
  if (order.kind === "conflict.resolve") {
    const merge = await startBaseMerge(workspace, order.payload.baseSha);
    if (merge !== null) return merge;
  }
  const agent = await deps.agent(req);
  if (deps.signal?.aborted)
    return mismatch("the procedure was canceled; its workspace is retained");
  const failed = failedRun(agent, order, deps.nowMs());
  if (failed !== null) {
    const reset = await resetTo(workspace, order.payload.headSha);
    return reset === null ? failed : mismatch(`${failed.refusal}; ${reset}`);
  }
  if (order.kind === "conflict.resolve" && (await mergeInProgress(workspace))) {
    const aborted = await abortMerge(workspace);
    return mismatch(
      `the procedure left the base merge unresolved${aborted === null ? "" : `; ${aborted}`}`,
    );
  }
  return { agent };
}

function usageOf(
  order: RoundOrder,
  run: AgentRun,
  startedAtMs: number,
  endedAtMs: number,
): UsageMetrics {
  const inputTokens = run.inputTokens ?? 0;
  const outputTokens = run.outputTokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    tokenBreakdown: [
      {
        provider: run.provider ?? "local",
        model: order.payload.execution.model,
        inputTokens,
        outputTokens,
        startedAtMs,
        endedAtMs: Math.max(startedAtMs, endedAtMs),
      },
    ],
  };
}
