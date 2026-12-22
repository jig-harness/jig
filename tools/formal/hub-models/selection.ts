import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../../plugin/shared/guarded-git-spawn.ts";
import type { HubModelIndex } from "./index-types.ts";
import { INDEX_PATH } from "./static-check.ts";

export interface Selection {
  readonly mode: "all" | "affected" | "named";
  readonly rules: ReadonlySet<string> | undefined;
  readonly reason: string;
}

/** Paths whose change can alter any check: the index, the checker and what it
    imports to run, lock and bound Apalache, and the documents the static check
    reads. */
export const ALL_PATHS = [
  INDEX_PATH,
  "tools/formal/hub-models/",
  "tools/formal/check-hub-models.ts",
  "tools/packages/child.ts",
  "lib/tree-root.ts",
  "lib/bounded-shell.ts",
  "lib/findings.ts",
  "lib/cli.ts",
  "lib/record.ts",
  "plugin/shared/time.ts",
  "plugin/shared/guarded-git-spawn.ts",
  "plugin/shared/guards.ts",
  "plugin/shared/outcome.ts",
  "plugin/shared/errors.ts",
  "plugin/shared/log.ts",
  "plugin/shared/dropped.ts",
  "plugin/shared/file-lock.ts",
  "plugin/shared/liveness.ts",
  "plugin/shared/process-table.ts",
  "plugin/shared/fixture-observer.ts",
  "design/hub-verification.md",
  "design/hub-protocol/verification-matrix.md",
];

const CATALOG_DIR = "design/hub-protocol/";

function changedPaths(root: string, base: string): string[] | undefined {
  const git = (args: string[]) =>
    spawnSync("git", args, {
      cwd: root,
      env: withoutLeakyGitEnv(),
      encoding: "utf8",
    });
  // NUL-delimited, so a quoted or unusual name keeps its exact identity, and
  // with no rename detection, so both sides of a move are listed.
  const diff = git(["diff", "--name-only", "-z", "--no-renames", base, "--"]);
  if (diff.status !== 0) return undefined;
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"]);
  if (untracked.status !== 0) return undefined;
  return `${diff.stdout}\0${untracked.stdout}`
    .split("\0")
    .filter((line) => line !== "");
}

/** The rules a change can affect. Anything uncertain selects every rule: a
    change to the index or the checker, an unreadable base, a new model file. */
export function affectedRules(
  root: string,
  index: HubModelIndex,
  base: string,
): Selection {
  const changed = changedPaths(root, base);
  if (changed === undefined)
    return {
      mode: "all",
      rules: undefined,
      reason: `cannot diff against ${base}; running everything`,
    };
  const shared = changed.find((path) =>
    ALL_PATHS.some((p) => path === p || path.startsWith(p)),
  );
  if (shared !== undefined)
    return {
      mode: "all",
      rules: undefined,
      reason: `${shared} affects every rule; running everything`,
    };
  const specs = new Map(index.operations.map((op) => [op.id, op.spec]));
  const rules = new Set<string>();
  for (const rule of index.rules) {
    const files = new Set([rule.model.path]);
    for (const t of rule.transitions)
      for (const id of t.operations) files.add(specs.get(id) ?? "");
    if (changed.some((path) => files.has(path))) rules.add(rule.id);
  }
  const specFiles = new Set(index.operations.map((op) => op.spec));
  const unknown = changed.find(
    (p) =>
      (p.startsWith("formal/quint/hub/") &&
        !index.rules.some((r) => r.model.path === p)) ||
      (p.startsWith(CATALOG_DIR) && !specFiles.has(p)),
  );
  if (unknown !== undefined)
    return {
      mode: "all",
      rules: undefined,
      reason: `${unknown} is not in the index; running everything`,
    };
  return {
    mode: "affected",
    rules,
    reason: `${changed.length} changed paths since ${base}`,
  };
}
