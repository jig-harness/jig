import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyEmptyRepo } from "../../../plugin/shared/__tests__/scratch-repo-templates.ts";

/** Give forge integration tests an isolated Git identity and executable directory. */
export function createThreadWorktree(
  prefix: string,
  env: Record<string, string>,
) {
  const tmpRoot = mkdtempSync(join(tmpdir(), prefix));
  const binDir = join(tmpRoot, "bin");
  const scratchWorktree = join(tmpRoot, "worktree");
  mkdirSync(binDir, { recursive: true });
  copyEmptyRepo(scratchWorktree, env, false);
  return { tmpRoot, binDir, scratchWorktree };
}
