/** The repository's `gc` declaration, read the same way by the machine's collector and the audit's configuration check. */
import { resolve } from "node:path";
import { isMapping } from "../../../../plugin/shared/config-layers.ts";
import { regenerablePaths } from "./gc-regenerable-paths.ts";
import { parseVerifiedFiles } from "./gc-verified-files.ts";
import {
  failed,
  type Failure,
  ok,
  type Outcome,
} from "../../../../plugin/shared/outcome.ts";

export type KindName =
  | "worktrees"
  | "tool-state"
  | "scratch"
  | "receipts"
  | "orca-terminals";

export const REPOSITORY_KINDS = ["worktrees", "tool-state", "scratch"] as const;
/** The kinds that belong to the machine, not to a repository. */
const MACHINE_KINDS = ["receipts", "orca-terminals"] as const;
/** A kind earlier releases collected; a machine record may still name it. */
const RETIRED_KINDS: readonly string[] = ["dispatch-state"];
export interface Declaration {
  kinds: Exclude<KindName, (typeof MACHINE_KINDS)[number]>[];
  worktree_roots: string[];
  scratch_prefixes: string[];
  /** Literal paths relative to a worktree; absent on older machine records. */
  regenerable_paths?: string[];
  verified_files?: Readonly<Record<string, string>>;
}
/** A configuration gc refuses: the run collects nothing and exits 2. */
export type Configured<T> = Outcome<T, "configuration">;
export function refused(reason: string): {
  ok: false;
  failure: Failure<"configuration">;
} {
  return failed("configuration", reason);
}
/** An absent section: a mapping with no fields. */
export function empty(): Record<string, unknown> {
  return {};
}
export function mapping(
  value: unknown,
  field: string,
): Configured<Record<string, unknown>> {
  return isMapping(value) ? ok(value) : refused(`${field} must be a mapping`);
}
export function keys(
  value: Record<string, unknown>,
  allowed: string[],
  field: string,
): Configured<undefined> {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  return unknown === undefined
    ? ok(undefined)
    : refused(`Unknown ${field}.${unknown}`);
}
export function list(value: unknown, field: string): Configured<string[]> {
  if (
    !Array.isArray(value) ||
    value.some((x) => typeof x !== "string" || !x.trim()) ||
    new Set(value).size !== value.length
  )
    return refused(`${field} must be a list of distinct nonempty strings`);
  return ok(value as string[]);
}
export function kindList(
  value: unknown,
  machine: boolean,
): Configured<KindName[]> {
  const result = list(value, "gc.kinds");
  if (!result.ok) return result;
  const allowed: readonly string[] = machine
    ? [...REPOSITORY_KINDS, ...MACHINE_KINDS]
    : REPOSITORY_KINDS;
  const current = machine
    ? result.value.filter((kind) => !RETIRED_KINDS.includes(kind))
    : result.value;
  if (current.some((kind) => !allowed.includes(kind)))
    return refused(`gc.kinds supports ${allowed.join(", ")}`);
  return ok(current as KindName[]);
}
export function parseDeclaration(
  value: unknown,
  root: string,
): Configured<Declaration> {
  const gc = value === undefined ? ok(empty()) : mapping(value, "gc");
  if (!gc.ok) return gc;
  const known = keys(
    gc.value,
    [
      "kinds",
      "worktree_roots",
      "scratch_prefixes",
      "regenerable_paths",
      "verified_files",
    ],
    "gc",
  );
  if (!known.ok) return known;
  const paths = (
    field: "worktree_roots" | "scratch_prefixes",
  ): Configured<string[]> => {
    const listed = list(gc.value[field] ?? [], `gc.${field}`);
    if (!listed.ok) return listed;
    const absolute = listed.value.map((path) => resolve(root, path));
    if (absolute.some((path) => path === resolve(path, "..")))
      return refused(`gc.${field} cannot name the filesystem root`);
    return ok(absolute);
  };
  const kinds = kindList(gc.value.kinds ?? [], false);
  if (!kinds.ok) return kinds;
  const worktree_roots = paths("worktree_roots");
  if (!worktree_roots.ok) return worktree_roots;
  const scratch_prefixes = paths("scratch_prefixes");
  if (!scratch_prefixes.ok) return scratch_prefixes;
  const regenerable = regenerablePaths(gc.value.regenerable_paths);
  if (!regenerable.ok) return regenerable;
  const verified = parseVerifiedFiles(gc.value.verified_files);
  if (!verified.ok) return verified;
  return ok({
    ...(verified.value === undefined ? {} : { verified_files: verified.value }),
    regenerable_paths: regenerable.value,
    kinds: kinds.value as Declaration["kinds"],
    worktree_roots: worktree_roots.value,
    scratch_prefixes: scratch_prefixes.value,
  });
}
