// Scope: what an order needs before anything is started for it: an operation
// this release offers, time left, places of its own, evidence that is still
// what the dispatcher froze, and an installed tool that runs its model.
// The checks that depend on bytes on disk at launch belong to verify.ts.
import { join } from "node:path";
import { agentEnv } from "./agent-env.ts";
import { checkAntigravityPolicy, probeAntigravityCli } from "./antigravity.ts";
import type { Inbox } from "./inbox.ts";
import { type Installed, programProblem, withOwnPlugin } from "./installed.ts";
import { operationProblem } from "./manifest.ts";
import { directoryBelow, emptyDirectoryBelow, overlaps } from "./paths.ts";
import type { Order } from "./protocol.ts";
import type { InstalledTool } from "./record.ts";
import {
  ok,
  type Outcome,
  type Refusal,
  refuse,
  unavailableTool,
} from "./refusal.ts";
import { reviewTargets, type ReviewTargets } from "./review.ts";
import { readSnapshot, type Snapshot } from "./snapshot.ts";
import type { WriteFrame } from "./stdout.ts";
import { type Checkpoint, checkPoint, endingOf, now } from "./time.ts";
import { TOOLS, toolFor } from "./tools.ts";
import { type Ending, untilSignedIn } from "./watch.ts";

export interface Session {
  readonly installed: Installed;
  readonly inbox: Inbox;
  readonly write: WriteFrame;
  /** The attempt's own directory, a real path: the session's working directory. */
  readonly root: string;
  /** Where attempts under way are on record (attempts.ts). */
  readonly attemptsDir: string;
  readonly say: (line: string) => void;
}

/** An order whose every precondition holds. */
export interface Prepared {
  readonly workspace: string;
  readonly outputDir: string;
  readonly snapshot: Snapshot;
  readonly tool: InstalledTool;
  readonly targets: ReviewTargets;
}

/** The installed tool that runs the order's model. */
function toolOf(order: Order, installed: Installed): Outcome<InstalledTool> {
  const { model } = order.payload.execution;
  const id = toolFor(model, process.env);
  const tool = installed.record.tools.find((entry) => entry.id === id);
  if (id === undefined)
    return refuse("dependency-unavailable", `no installed tool runs ${model}`);
  if (tool === undefined)
    return unavailableTool(
      refuse("dependency-unavailable", `no installed tool runs ${model}`),
    );
  const { managed } = TOOLS[tool.id];
  if (managed.on === "nothing")
    return refuse(
      "dependency-unavailable",
      `managed ${tool.id} launch is not available: ${managed.reason}`,
    );
  const unavailable = programProblem(tool.program, tool.id);
  return unavailable === undefined
    ? ok(withOwnPlugin(tool, installed.record))
    : unavailableTool(unavailable);
}

/** Mounts and connectors are an option of the protocol this harness does not have. */
function scaffoldingProblem(order: Order): Refusal | undefined {
  const { requiredConnectors, approvedConnectors, contextMounts } =
    order.payload;
  const asked = [requiredConnectors, approvedConnectors, contextMounts];
  return asked.some((list) => (list?.length ?? 0) > 0)
    ? refuse(
        "dependency-unavailable",
        "this harness provides no connector and no context mount",
      )
    : undefined;
}

/** Fast policy precheck for tool-specific constraints before scanning the git worktree. */
function toolPolicyPrecheck(
  order: Order,
  tool: InstalledTool,
  workspace: string,
  outputDir: string,
  snapshotPath: string,
): Refusal | undefined {
  if (tool.id !== "antigravity") return undefined;
  return checkAntigravityPolicy({
    orderKind: order.kind,
    workspace,
    outputDir,
    snapshotPath,
    pluginRoot: tool.pluginRoot,
    env: process.env,
  });
}

/** Async tool-specific CLI probes honoring deadlines and pending cancellations. */
async function toolProbePrecheck(
  order: Order,
  tool: InstalledTool,
  session: Session,
  checkpoint?: Checkpoint,
): Promise<Refusal | Ending | undefined> {
  if (tool.id !== "antigravity") return undefined;
  return untilSignedIn(
    () =>
      probeAntigravityCli({
        program: tool.program,
        probeEnv: agentEnv(process.env, "antigravity"),
        deadlineAtMs: order.payload.execution.deadlineAtMs,
        checkpoint,
        inbox: session.inbox,
      }),
    // Retry an unanswered sign-in probe, but return a known startup failure.
    (came) =>
      came !== undefined &&
      "code" in came &&
      came.code === "deadline-passed" &&
      !came.toolUnavailable,
    order,
    session,
  );
}

export async function prepare(
  order: Order,
  session: Session,
  checkpoint?: Checkpoint,
): Promise<Outcome<Prepared> | Ending> {
  const { installed, root } = session;
  const { execution, snapshot: delivery } = order.payload;
  try {
    checkPoint(checkpoint);
    const early =
      operationProblem(installed.manifest, order.kind) ??
      (execution.deadlineAtMs <= now()
        ? refuse("deadline-passed", "the order's deadline has passed")
        : scaffoldingProblem(order));
    if (early !== undefined) return early;
    const snapshot = readSnapshot(root, delivery, order);
    checkPoint(checkpoint);
    if (!snapshot.ok) return snapshot;
    const targets =
      order.kind === "review.respond"
        ? reviewTargets(order.payload, snapshot.value)
        : ok({ threads: [], findings: [] });
    if (!targets.ok) return targets;
    const tool = toolOf(order, installed);
    if (!tool.ok) return tool;
    const workspace = directoryBelow(
      root,
      execution.workspaceRef,
      "the workspace",
    );
    if (!workspace.ok) return workspace;
    const outputDir = emptyDirectoryBelow(
      root,
      execution.outputDir,
      "the output directory",
    );
    if (!outputDir.ok) return outputDir;
    const snapshotPath = join(root, delivery.snapshotRef);
    const places = [workspace.value, outputDir.value];
    if (
      overlaps(workspace.value, outputDir.value) ||
      places.some((dir) => overlaps(dir, snapshotPath))
    )
      return refuse(
        "invalid-request",
        "the workspace, the output directory and the snapshot are not apart",
      );
    const policyProblem = toolPolicyPrecheck(
      order,
      tool.value,
      workspace.value,
      outputDir.value,
      snapshotPath,
    );
    if (policyProblem !== undefined) return policyProblem;
    checkPoint(checkpoint);
    const probeProblem = await toolProbePrecheck(
      order,
      tool.value,
      session,
      checkpoint,
    );
    if (probeProblem !== undefined) return probeProblem;
    checkPoint(checkpoint);
    return ok({
      workspace: workspace.value,
      outputDir: outputDir.value,
      snapshot: snapshot.value,
      tool: tool.value,
      targets: targets.value,
    });
  } catch (error) {
    return endingOf(error);
  }
}
