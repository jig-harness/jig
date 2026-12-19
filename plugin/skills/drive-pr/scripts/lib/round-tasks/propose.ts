/**
 * A round task's proposal, read from what its procedure left in the
 * workspace: the commits on top of the order's head become a `patch`
 * artifact, a short `evidence` artifact names the resulting head, and a
 * review round adds its `review-reply` artifact and thread outcomes
 * (`review.ts`). A task that proposes nothing is refused.
 */
import {
  type ArtifactRef,
  PROPOSED_KIND,
  type RoundOrder,
  type RoundReply,
  type UsageMetrics,
  WORKER_EXIT,
} from "./orders.ts";
import { reviewProposal } from "./review.ts";
import { type RoundTaskResult, refuse, replyId } from "./reply.ts";
import type { AgentRun } from "./run.ts";
import {
  commitsSince,
  descendsFrom,
  diffSince,
  headOf,
  writeArtifact,
} from "./workspace.ts";

interface Written {
  artifacts: ArtifactRef[];
  patchDigest: string | undefined;
  committed: boolean;
}

/** The patch and evidence artifacts; `null` when the procedure rewrote history below the head. */
async function workspaceArtifacts(
  order: RoundOrder,
  workspace: string,
  outDir: string,
  summary: string,
): Promise<Written | null> {
  const p = order.payload;
  if (!(await descendsFrom(workspace, p.headSha))) return null;
  const commits = await commitsSince(workspace, p.headSha);
  const head = (await headOf(workspace)) ?? p.headSha;
  const write = (id: "patch" | "evidence", name: string, content: string) =>
    writeArtifact(outDir, p.execution.outputDir, id, id, name, content);
  const artifacts: ArtifactRef[] = [];
  if (commits.length > 0)
    artifacts.push(
      write(
        "patch",
        "patch.diff",
        (await diffSince(workspace, p.headSha)) ?? "",
      ),
    );
  artifacts.push(
    write(
      "evidence",
      "evidence.json",
      `${JSON.stringify({ head, commits: commits.length, summary })}\n`,
    ),
  );
  return {
    artifacts,
    patchDigest: artifacts.find((a) => a.kind === "patch")?.digest,
    committed: commits.length > 0,
  };
}

function proposed(order: RoundOrder, payload: object): RoundTaskResult {
  const reply = {
    kind: PROPOSED_KIND[order.kind],
    v: 1 as const,
    id: replyId(order.id),
    replyTo: order.id,
    payload,
  };
  return { exit: WORKER_EXIT.proposed, reply: reply as RoundReply };
}

function reviewReply(
  order: Extract<RoundOrder, { kind: "review.respond" }>,
  outDir: string,
  base: object,
  written: Written,
): RoundTaskResult {
  const review = reviewProposal(order, outDir, written.committed);
  if ("refusal" in review)
    return refuse(order, "proposal-mismatch", review.refusal);
  if (written.patchDigest === undefined && review.artifact === null)
    return refuse(order, "proposal-mismatch", "the procedure proposed nothing");
  return proposed(order, {
    ...base,
    ...(written.patchDigest === undefined
      ? {}
      : { patchDigest: written.patchDigest }),
    threadOutcomes: review.outcomes,
    artifacts: [
      ...written.artifacts,
      ...(review.artifact === null ? [] : [review.artifact]),
    ],
  });
}

/** The reply for what the procedure left in `workspace`. */
export async function propose(
  order: RoundOrder,
  workspace: string,
  outDir: string,
  run: AgentRun,
  usage: UsageMetrics,
): Promise<RoundTaskResult> {
  const p = order.payload;
  const written = await workspaceArtifacts(
    order,
    workspace,
    outDir,
    run.summary,
  );
  if (written === null)
    return refuse(
      order,
      "proposal-mismatch",
      "the procedure rewrote history below the order's head",
    );
  const base = {
    workId: p.workId,
    attempt: p.attempt,
    evidenceRevision: p.snapshot.evidenceRevision,
    usage,
    summary: (run.summary.trim() || `${order.kind} round`).slice(0, 1024),
  };
  if (order.kind === "review.respond")
    return reviewReply(order, outDir, base, written);
  if (written.patchDigest === undefined)
    return refuse(
      order,
      "proposal-mismatch",
      "the procedure made no commit on top of the order's head",
    );
  const checks =
    order.kind === "ci.repair"
      ? { localChecksPassed: run.checksPassed }
      : { checksPassed: run.checksPassed };
  return proposed(order, {
    ...base,
    expectedHeadSha: p.headSha,
    patchDigest: written.patchDigest,
    artifacts: written.artifacts,
    ...checks,
  });
}
