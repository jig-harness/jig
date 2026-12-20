// Scope: the directory of one attempt: a worktree of the bound repository at
// the offered commit with its dependencies, an empty place for what the agent
// leaves, and the frozen snapshots of the evidence. The harness checks all
// three again.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isWorkerSnapshotFile,
  type WorkerSnapshotFile,
} from "@jig/protocol/worker-files";
import { installDependencies } from "./dependencies.ts";
import type { Grant } from "./hub.ts";
import { ProgramFailed, runTool } from "./process.ts";
import type { Offer } from "./slot.ts";

const GIT_MS = 300_000;
export const WORKSPACE = "workspace";
export const OUTPUT = "output";

const sha256 = (text: string) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** The digest of a clean checkout: canonical JSON, so the names are in order. */
export const workspaceDigest = (repo: string, baseSha: string): string =>
  sha256(
    JSON.stringify({
      baseSha,
      dirtyTrackedFileHashes: [],
      headSha: baseSha,
      repo,
    }),
  );

/** What an order's snapshot says of the work beside its identity. */
export type Evidence = Pick<
  WorkerSnapshotFile,
  "tracker" | "pr" | "threads" | "failedChecks"
>;

export function attemptWorkspace(git: string, clone: string, root: string) {
  // A hook of the repository would run as this host, outside every boundary.
  const inClone = (args: readonly string[], signal: AbortSignal) =>
    runTool(git, ["-C", clone, "-c", "core.hooksPath=/dev/null", ...args], {
      signal,
      timeoutMs: GIT_MS,
    });

  return {
    async create(baseSha: string, signal: AbortSignal): Promise<void> {
      mkdirSync(join(root, OUTPUT), { recursive: true, mode: 0o700 });
      mkdirSync(join(root, "snapshots"), { mode: 0o700 });
      const commit = `${baseSha}^{commit}`;
      try {
        await inClone(["cat-file", "-e", commit], signal);
      } catch (error) {
        if (!(error instanceof ProgramFailed) || signal.aborted) throw error;
        await inClone(["fetch", "--no-tags", "origin", baseSha], signal);
      }
      const at = join(root, WORKSPACE);
      await inClone(["worktree", "add", "--detach", at, baseSha], signal);
      await installDependencies(root, at, signal);
    },

    /** Freeze what the evidence says now, and how an order names the file. */
    freeze(
      name: string,
      offer: Offer,
      grant: Grant,
      evidence: Evidence,
      now: number,
    ) {
      const snapshot: WorkerSnapshotFile = {
        snapshotId: sha256(`${grant.leaseId}:${name}`).slice(7, 39),
        workId: grant.workId,
        repo: offer.repo,
        evidenceRevision: grant.evidenceRevision,
        authorityGeneration: grant.authorityGeneration,
        observedAtMs: now,
        ...evidence,
      };
      if (!isWorkerSnapshotFile(snapshot))
        throw new ProgramFailed(
          "The evidence does not fit a worker's snapshot",
        );
      const body = JSON.stringify(snapshot);
      const snapshotRef = `snapshots/${name}.json`;
      writeFileSync(join(root, snapshotRef), body, { flag: "wx", mode: 0o444 });
      const delivery = {
        mode: "file-ref" as const,
        snapshotDigest: sha256(body),
        evidenceRevision: grant.evidenceRevision,
        snapshotRef,
      };
      return { snapshot, delivery };
    },

    async remove(): Promise<void> {
      rmSync(root, { recursive: true, force: true });
      await inClone(["worktree", "prune"], AbortSignal.timeout(GIT_MS));
    },
  };
}

export type Workspace = ReturnType<typeof attemptWorkspace>;
