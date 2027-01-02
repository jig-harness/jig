/**
 * The order frame the level-1 loop builds for a round, as a dispatcher would:
 * a local work id, attempt and authority generation 1, the round's evidence
 * staged as a snapshot file with its digest, and an execution spec whose
 * output directory is the round's own.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OrderKind, RoundOrder } from "../round-tasks/orders.ts";
import { sha256Digest } from "../round-tasks/workspace.ts";
import type { PrView } from "./forge.ts";

/** At most this many threads travel in one review order. */
const THREADS_PER_ORDER = 50;

export interface FrameInput {
  view: PrView;
  task: OrderKind;
  round: number;
  workspace: string;
  /** The loop's output root; the round's directory is `r<round>` under it. */
  outputRoot: string;
  model: string;
  deadlineAtMs: number;
  observedAtMs: number;
}

/** `local-<owner>.<name>-<pr>-r<round>`: a work id the protocol's subject id pattern admits. */
function localWorkId(repo: string, pr: number, round: number): string {
  return `local-${repo.replace("/", ".")}-${pr}-r${round}`;
}

function snapshotOf(input: FrameInput, workId: string): object {
  const { view } = input;
  return {
    snapshotId: createHash("sha256")
      .update(`${workId}:${view.headSha}`)
      .digest("hex")
      .slice(0, 32),
    workId,
    repo: view.repo,
    evidenceRevision: 1,
    authorityGeneration: 1,
    observedAtMs: input.observedAtMs,
    pr: {
      prNumber: view.number,
      branch: view.branch,
      headSha: view.headSha,
      baseSha: view.baseSha,
      mergeableState: view.mergeable === "CONFLICTING" ? "dirty" : "clean",
      ...(view.title ? { title: view.title.slice(0, 256) } : {}),
    },
    threads: view.threads.slice(0, 200).map((t) => ({
      threadId: t.threadId,
      threadRevision: t.threadRevision,
      ...(t.path === undefined ? {} : { path: t.path }),
      ...(t.line === undefined ? {} : { line: t.line }),
      resolved: false,
      comments: t.comments
        .slice(0, 50)
        .map(({ author, body, createdAtMs }) => ({
          author,
          body,
          createdAtMs,
        })),
    })),
    failedChecks: view.failedChecks.slice(0, 64),
  };
}

/** Stage the round's snapshot and build its order frame. */
export function buildOrder(input: FrameInput): RoundOrder {
  const { view, task, round } = input;
  const workId = localWorkId(view.repo, view.number, round);
  const outputDir = `r${round}`;
  const roundDir = join(input.outputRoot, outputDir);
  mkdirSync(roundDir, { recursive: true });
  const snapshotPath = join(roundDir, "snapshot.json");
  const snapshotBytes = `${JSON.stringify(snapshotOf(input, workId))}\n`;
  writeFileSync(snapshotPath, snapshotBytes);
  const base = {
    workId,
    attempt: 1,
    authorityGeneration: 1,
    repo: view.repo,
    prNumber: view.number,
    headSha: view.headSha,
    snapshot: {
      mode: "file-ref" as const,
      snapshotDigest: sha256Digest(snapshotBytes),
      evidenceRevision: 1,
      snapshotRef: snapshotPath,
    },
    execution: {
      workspaceRef: input.workspace,
      outputDir,
      procedure: task,
      model: input.model,
      deadlineAtMs: input.deadlineAtMs,
    },
    publicationMode: "proposal-only" as const,
  };
  const id = `${workId.replace(/[:/]/g, ".")}-o1`;
  if (task === "conflict.resolve")
    return {
      kind: task,
      v: 1,
      id,
      payload: { ...base, branch: view.branch, baseSha: view.baseSha },
    };
  if (task === "ci.repair")
    return {
      kind: task,
      v: 1,
      id,
      payload: {
        ...base,
        branch: view.branch,
        failedChecks: view.failedChecks.slice(0, 64).map((c) => c.checkName),
      },
    };
  return {
    kind: task,
    v: 1,
    id,
    payload: {
      ...base,
      threads: view.threads.slice(0, THREADS_PER_ORDER).map((t) => ({
        threadId: t.threadId,
        threadRevision: t.threadRevision,
      })),
    },
  };
}
