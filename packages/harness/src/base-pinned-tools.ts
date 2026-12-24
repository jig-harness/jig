// Scope: the tools that a commit's mise files pin, read from the repository's
// objects. An agent's isolation takes them from the base commit and not from
// the worktree, whose files a pull request's own changes may be.
import {
  MAX_MISE_BYTES,
  type ReadPinnedTools,
  readPinnedToolsWith,
} from "@jig/protocol/pinned-tools";
import { GitObjects } from "./git-objects.ts";
import { readCommitFile } from "./pr-guidance.ts";

/** The tools that the mise files of `commit` pin, in the repository whose objects `commonDir` holds. */
export function basePinnedTools(
  commonDir: string,
  commit: string,
): ReadPinnedTools {
  try {
    const objects = new GitObjects(commonDir);
    return readPinnedToolsWith((name) => {
      const read = readCommitFile(objects, commit, name, MAX_MISE_BYTES);
      if (read.status === "missing") return {};
      return read.status === "ok"
        ? { text: read.content }
        : { reason: `${name} at ${commit} cannot be read (${read.reason})` };
    });
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `${commit} cannot be read (${said})` };
  }
}
