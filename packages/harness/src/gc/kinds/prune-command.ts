/** A confirmed, machine-installed cache maintenance command. */
import { lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { attempt, ok } from "../../../../../plugin/shared/outcome.ts";
import { run } from "../../../../../plugin/shared/proc.ts";
import { scrubbedEnv } from "../../../../../plugin/shared/repo-command.ts";
import {
  PRUNE_COMMAND_TIMEOUT_SEC,
  REPO_COMMAND_MAX_OUTPUT_BYTES,
} from "../../../../../plugin/shared/repo-commands.ts";
import { insideCheckout } from "../checkout.ts";
import { gitEnvironment } from "../git.ts";
import type { CollectionKind } from "../types.ts";

export function pruneCommandKind(
  repository: string,
  declaration: string,
  argv: string[],
): CollectionKind {
  const executable = argv[0] ?? "";
  return {
    name: "prune-command",
    repository,
    declaration,
    inventory: async () => ok([{ id: executable }]),
    prove: async () => ({
      state: "dead",
      reason: "cache pruning declared for collection runs",
    }),
    collect: async () => {
      const installed = attempt(
        "unreadable",
        "prune executable",
        () =>
          realpathSync.native(executable) === executable &&
          lstatSync(executable).isFile() &&
          !insideCheckout(executable) &&
          (process.platform !== "win32" || /\.(exe|com)$/i.test(executable)),
      );
      if (!installed.ok || !installed.value)
        return {
          outcome: "failed",
          reason: installed.ok
            ? "prune executable must be a canonical installed program outside Git checkouts"
            : installed.failure.reason,
        };
      const result = await run(argv, {
        cwd: dirname(executable),
        env: scrubbedEnv(gitEnvironment()),
        timeoutSec: PRUNE_COMMAND_TIMEOUT_SEC,
        maxBufferBytes: REPO_COMMAND_MAX_OUTPUT_BYTES,
        reapGroup: true,
      });
      const details = {
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
      };
      if (result.timedOut)
        return {
          outcome: "failed",
          reason: "prune command timed out",
          details,
        };
      if (result.bufferExceeded)
        return {
          outcome: "failed",
          reason: "prune command exceeded the output limit",
          details,
        };
      if (result.groupSurvived)
        return {
          outcome: "failed",
          reason: "prune command left processes running",
          details,
        };
      if (result.spawnFailed || result.code !== 0)
        return {
          outcome: "failed",
          reason: `prune command exited with status ${result.code}`,
          details,
        };
      return {
        outcome: "collected",
        reason: "prune command completed",
        details,
      };
    },
    describe: (resource) => `prune cache with ${resource.id}`,
    // Collecting runs already hold the machine-wide heavy-run lock.
    exclusive: (body) => body(),
  };
}
