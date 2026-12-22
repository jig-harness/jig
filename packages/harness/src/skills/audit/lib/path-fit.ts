import { existsSync, lstatSync } from "node:fs";
import { join, posix } from "node:path";
import { PR_GUIDANCE_MAX_BYTES } from "../../../../../../plugin/shared/drive/pr-templates.ts";
import { attempt } from "../../../../../../plugin/shared/outcome.ts";
import { configuredAt, repoRelativeAt, trackedFiles } from "./repo.ts";
import type { Field, Finding } from "./schema.ts";

/**
 * Whether the repository tracks `path`: the follow-up reads a repository
 * arm's files from the integration branch, where an untracked or ignored
 * file does not exist.
 */
function trackedFromRoot(root: string, path: string): boolean {
  const name = posix
    .normalize(path.trim().replace(/\\/g, "/"))
    .replace(/^\.\//, "");
  return trackedFiles(root).includes(name);
}

/** The finding reporting an expected path that does not exist. */
function missingFinding(
  field: Field,
  value: string,
  required: boolean,
): Finding {
  const refusal = required
    ? `; ${field.read_by.join(", ")} refuse(s) to run`
    : "";
  return {
    id: `derivation:${field.path}`,
    severity: required ? "error" : "warning",
    message: `${field.path}: ${value} does not exist${refusal}`,
  };
}

/** Whether any ancestor directory of `rel` below `root` is a symbolic link. */
function hasSymlinkAncestor(root: string, rel: string): boolean {
  const parts = posix
    .normalize(rel.trim().replace(/\\/g, "/"))
    .replace(/^\.\//, "")
    .split("/");
  let current = root;
  for (const segment of parts.slice(0, -1)) {
    current = join(current, segment);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * The finding reporting a path that exists but is not a regular file, or
 * `null` when it is one: a field that reads a file reports a directory
 * rather than passing a path its reader refuses.
 */
function notRegularFile(
  field: Field,
  value: string,
  resolved: string,
  root: string,
): Finding | null {
  if (hasSymlinkAncestor(root, value))
    return {
      id: `derivation:${field.path}`,
      severity: "warning",
      message: `${field.path}: ${value} traverses a symbolic link; ${field.read_by.join(", ")} will not read it`,
    };
  const stat = attempt("stat", "cannot stat file", () => lstatSync(resolved));
  if (!stat.ok || !stat.value.isFile())
    return {
      id: `derivation:${field.path}`,
      severity: "warning",
      message: `${field.path}: ${value} is not a regular file; ${field.read_by.join(", ")} will not read it`,
    };
  if (
    field.path === "pull_requests.instructions" &&
    stat.value.size > PR_GUIDANCE_MAX_BYTES
  )
    return {
      id: `derivation:${field.path}`,
      severity: "warning",
      message: `${field.path}: ${value} exceeds ${PR_GUIDANCE_MAX_BYTES} bytes; ${field.read_by.join(", ")} will not read it`,
    };
  return null;
}

/** A configured path that does not exist, when the field expects it to. */
export function pathFindings(
  field: Field,
  value: unknown,
  root: string,
  fromRoot = false,
): Finding[] {
  if (!field.exists || field.exists === "machine") return [];
  if (typeof value !== "string" || value.trim() === "") return [];
  const checkFromRoot = fromRoot || field.path === "pull_requests.instructions";
  if (!checkFromRoot && value.startsWith("~")) return [];
  const resolved = (checkFromRoot ? repoRelativeAt : configuredAt)(root, value);
  if (!existsSync(resolved))
    return [missingFinding(field, value, field.exists === "required")];
  const wrong =
    field.file === true ? notRegularFile(field, value, resolved, root) : null;
  if (wrong !== null) return [wrong];
  return !checkFromRoot || trackedFromRoot(root, value)
    ? []
    : [missingFinding(field, value, field.exists === "required")];
}
