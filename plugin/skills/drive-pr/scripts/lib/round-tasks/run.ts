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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type OrderKind,
  type RoundOrder,
  type UsageMetrics,
  WORKER_EXIT,
} from "./orders.ts";
import { propose } from "./propose.ts";
import { refuse, type RoundTaskResult } from "./reply.ts";
import { readOrder } from "./validate.ts";
import {
  abortMerge,
  headOf,
  mergeBase,
  mergeInProgress,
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
  ok: boolean;
  summary: string;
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
  /** The directory every order's relative `execution.outputDir` is under. */
  outputRoot: string;
  nowMs: () => number;
}

function snapshotFault(order: RoundOrder): string | null {
  const snap = order.payload.snapshot;
  if (snap.mode !== "file-ref") return null;
  let bytes: Buffer;
  try {
    bytes = readFileSync(snap.snapshotRef);
  } catch {
    return `the snapshot ${snap.snapshotRef} does not read`;
  }
  return sha256Digest(bytes) === snap.snapshotDigest
    ? null
    : "the snapshot's digest does not match the order";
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
  const snapFault = snapshotFault(order);
  if (snapFault !== null) return refuse(order, "digest-mismatch", snapFault);
  const head = await headOf(workspace);
  if (head !== p.headSha)
    return refuse(
      order,
      "stale-revision",
      `the workspace is at ${head ?? "an unreadable head"}, not the order's ${p.headSha}`,
    );
  const outDir = join(deps.outputRoot, p.execution.outputDir);
  const startedAtMs = deps.nowMs();
  const run = await runProcedure(order, workspace, outDir, deps);
  if ("refusal" in run) return refuse(order, "proposal-mismatch", run.refusal);
  const usage = usageOf(order, run.agent, startedAtMs, deps.nowMs());
  return propose(order, workspace, outDir, run.agent, usage);
}

async function runProcedure(
  order: RoundOrder,
  workspace: string,
  outDir: string,
  deps: RoundTaskDeps,
): Promise<{ agent: AgentRun } | { refusal: string }> {
  const req: AgentRequest = {
    kind: order.kind,
    order,
    workspace,
    outDir,
    snapshotPath: order.payload.snapshot.snapshotRef,
  };
  if (order.kind === "conflict.resolve") {
    const merged = await mergeBase(workspace, order.payload.baseSha);
    if (merged === "failed")
      return { refusal: "the base merge failed before any conflict" };
    if (merged === "clean")
      return {
        agent: {
          ok: true,
          summary: "The base merged without conflicts.",
          checksPassed: false,
        },
      };
  }
  const agent = await deps.agent(req);
  if (order.kind === "conflict.resolve" && (await mergeInProgress(workspace))) {
    await abortMerge(workspace);
    return { refusal: "the procedure left the base merge unresolved" };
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
