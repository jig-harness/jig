import { isDeepStrictEqual } from "node:util";
import {
  isMapping,
  OVERLAY_RELPATH,
  parseConfigText,
  valueAt,
} from "../../shared/config-layers.ts";
import { matchesGlob } from "../../shared/glob.ts";
import { attempt } from "../../shared/outcome.ts";
import { type MergePolicy, repositoryRelative } from "./merge-policy-config.ts";
import type { MergeFile, MergePolicyInput } from "./merge-policy.ts";

const PROTECTED = [
  ".config{,/**}",
  "**/agents.md",
  ".claude/skills{,/**}",
  "**/codeowners",
  "scripts/{gates,dispatch-gates,test,area-validation,change-areas,review-risk}.ts",
  "scripts/{check,gates}-*.ts",
  "tools/quality{,/**}",
  ".github/{actions,agents,instructions,prompts,review}{,/**}",
  ".github/copilot-instructions.md",
  "{.coderabbit,.greptile,.pr_agent,.qodo,.reviewdog,.sourcery}{,/**,.*}",
  "**/{branch-protection,branch_protection,ruleset,rulesets}{,/**,.*}",
  "**/{review-config,reviewer-config,review-prompts,reviewer-prompts}{,/**,.*}",
];

/** These dispatch fields can also change the stop label or whose commits are trusted. */
const DISPATCH_MERGE_CONTROLS = [
  "dispatch.labels.prefix",
  "dispatch.adopt.authors",
];

function dispatchOnly(value: MergePolicyInput["overlay"]): boolean {
  if (value === undefined) return false;
  const parsed = attempt(
    "invalid-overlay",
    "the pull request's configuration could not be read",
    () => ({
      before: parseConfigText(value.before, OVERLAY_RELPATH),
      after: parseConfigText(value.after, OVERLAY_RELPATH),
    }),
  );
  if (!parsed.ok) return false;
  const { dispatch: previous, ...before } = parsed.value.before;
  const { dispatch: proposed, ...after } = parsed.value.after;
  if (previous !== undefined && !isMapping(previous)) return false;
  if (proposed !== undefined && !isMapping(proposed)) return false;
  return (
    !isDeepStrictEqual(previous, proposed) &&
    isDeepStrictEqual(before, after) &&
    DISPATCH_MERGE_CONTROLS.every((key) =>
      isDeepStrictEqual(
        valueAt(parsed.value.before, key),
        valueAt(parsed.value.after, key),
      ),
    )
  );
}

export function filePaths(file: MergeFile): readonly string[] {
  return file.previousPath === undefined
    ? [file.path]
    : [file.path, file.previousPath];
}

const FILE_STATUSES = new Set([
  "added",
  "removed",
  "modified",
  "renamed",
  "copied",
  "changed",
  "unchanged",
]);

export function readableFiles(
  files: readonly MergeFile[] | null,
): files is readonly MergeFile[] {
  return (
    files !== null &&
    files.length > 0 &&
    new Set(files.map((file) => file.path)).size === files.length &&
    files.every(
      (file) =>
        FILE_STATUSES.has(file.status) &&
        ((file.status !== "renamed" && file.status !== "copied") ||
          file.previousPath !== undefined) &&
        filePaths(file).every(repositoryRelative),
    )
  );
}

export function matchedPath(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => matchesGlob(path, glob));
}

/** The first changed path no class can admit, including a protected rename source. */
export function protectedPath(
  policy: MergePolicy,
  files: readonly MergeFile[],
  overlay: MergePolicyInput["overlay"],
): string | undefined {
  for (const file of files) {
    for (const path of filePaths(file)) {
      const folded = path.toLowerCase();
      if (
        folded === policy.changeAreasCatalog?.toLowerCase() ||
        matchedPath(path, policy.protectedPaths)
      )
        return path;
      if (!matchedPath(folded, PROTECTED)) continue;
      if (
        path === OVERLAY_RELPATH &&
        file.status === "modified" &&
        file.previousPath === undefined &&
        dispatchOnly(overlay)
      )
        continue;
      return path;
    }
  }
  return undefined;
}

const WORKFLOWS = ".github/workflows";

export function workflowPath(path: string): boolean {
  const folded = path.toLowerCase();
  return folded === WORKFLOWS || folded.startsWith(`${WORKFLOWS}/`);
}

/** A workflow must be allowed by a selector written under the workflow directory. */
export function explicitWorkflow(
  path: string,
  globs: readonly string[],
): boolean {
  return globs.some(
    (glob) => glob.startsWith(`${WORKFLOWS}/`) && matchesGlob(path, glob),
  );
}
