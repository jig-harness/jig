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

const ALL_PATHS = [
  INDEX_PATH,
  "tools/formal/hub-models/",
  "tools/formal/check-hub-models.ts",
];

function changedPaths(root: string, base: string): string[] | undefined {
  const git = (args: string[]) =>
    spawnSync("git", args, {
      cwd: root,
      env: withoutLeakyGitEnv(),
      encoding: "utf8",
    });
  const diff = git(["diff", "--name-only", base, "--"]);
  if (diff.status !== 0) return undefined;
  const untracked = git(["ls-files", "--others", "--exclude-standard"]);
  return `${diff.stdout}\n${untracked.stdout}`
    .split("\n")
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
  const modelFile = changed.find(
    (p) =>
      p.startsWith("formal/quint/hub/") &&
      !index.rules.some((r) => r.model.path === p),
  );
  if (modelFile !== undefined)
    return {
      mode: "all",
      rules: undefined,
      reason: `${modelFile} is not in the index; running everything`,
    };
  return {
    mode: "affected",
    rules,
    reason: `${changed.length} changed paths since ${base}`,
  };
}
