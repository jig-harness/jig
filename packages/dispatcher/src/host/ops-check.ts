// Scope: asks a repository's own `plan_epic.ops_check_command` whether an
// issue's operator steps are complete. The command and the files it runs come
// from the managed base branch. It runs in the isolation of a workspace's
// setup, so it sees that checkout and no file, token or network of this host.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type OpsCheck,
  runOpsCheck,
} from "../../../../plugin/shared/ops-check.ts";
import { REPO_COMMAND_MAX_OUTPUT_BYTES } from "../../../../plugin/shared/repo-commands.ts";
import { Unanswered } from "../publisher/problem.ts";
import type { HostConfig } from "./config.ts";
import { runInWorkspace } from "./dependencies.ts";
import { attemptWorkspace, WORKSPACE } from "./workspace.ts";

export interface OpsQuestion {
  readonly repo: string;
  /** The commit of the base branch that names the command. */
  readonly baseSha: string;
  readonly command: readonly string[];
  /** The issue as the tracker's people name it, `#12` or `ENG-12`. */
  readonly key: string;
  /** Names the directory, so that a later process of the attempt clears it. */
  readonly leaseId: string;
  readonly signal: AbortSignal;
}

/** Ask in a checkout of its own. Whatever keeps the command from answering is
 * the answer `unchecked`, which closes nothing. */
export const askOpsCheck =
  (
    config: Pick<
      HostConfig,
      "git" | "repositories" | "registries" | "attempts"
    >,
    run = runInWorkspace,
  ) =>
  async (question: OpsQuestion): Promise<OpsCheck> => {
    const { repo, baseSha, command, key, leaseId, signal } = question;
    // Attempt cleanup removes this directory even if the check never resumes.
    const root = join(config.attempts, leaseId, "ops-check");
    const workspace = attemptWorkspace(
      config.git,
      config.repositories[repo] ?? "",
      root,
      config.registries[repo] ?? [],
    );
    const answer = await runOpsCheck(command, key, async (argv, options) => {
      // An earlier process of this attempt may have ended in the middle.
      await workspace.remove();
      mkdirSync(root, { recursive: true, mode: 0o700 });
      try {
        await workspace.create({ sha: baseSha, base: baseSha }, signal);
        const late = AbortSignal.timeout((options.timeoutSec ?? 0) * 1_000);
        const { code, said, stdout, isTooLong } = await run(
          root,
          join(root, WORKSPACE),
          argv,
          AbortSignal.any([signal, late]),
          REPO_COMMAND_MAX_OUTPUT_BYTES,
        );
        return {
          code: code ?? 1,
          stdout,
          stderr: said,
          stderrTail: said,
          timedOut: late.aborted && code === null,
          bufferExceeded: isTooLong,
          spawnFailed: false,
        };
      } finally {
        await workspace.remove();
      }
    });
    // The host is stopping, and a later process asks again.
    if (signal.aborted) throw new Unanswered("The ops check was stopped");
    return answer;
  };
