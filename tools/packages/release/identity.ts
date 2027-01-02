// Scope: what a build from this checkout says of itself: the commit, whether
// files differ from it, and never a release's number.
import type { Build } from "../../../packages/protocol/src/build-identity.ts";
import { git } from "../../plugin/artifact.ts";

export const headCommit = (root: string): string =>
  git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();

/** Whether a tracked file, or a new one that is not ignored, differs from the commit. */
export const isChanged = (root: string): boolean =>
  git(root, ["status", "--porcelain", "--untracked-files=normal"]) !== "";

export const checkoutBuild = (root: string): Build => ({
  version: null,
  commit: headCommit(root),
  changed: isChanged(root),
});
