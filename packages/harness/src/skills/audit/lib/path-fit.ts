import { existsSync, lstatSync } from "node:fs";
import { posix } from "node:path";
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

/**
 * The finding reporting a path that exists but is not a regular file, or
 * `null` when it is one: a field that reads a file reports a directory
 * rather than passing a path its reader refuses.
 */
function notRegularFile(
  field: Field,
  value: string,
  resolved: string,
): Finding | null {
  const stat = attempt("stat", "cannot stat icon", () => lstatSync(resolved));
  if (stat.ok && stat.value.isFile()) return null;
  return {
    id: `derivation:${field.path}`,
    severity: "warning",
    message: `${field.path}: ${value} is not a regular file; ${field.read_by.join(", ")} will not read it`,
  };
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
  if (!fromRoot && value.startsWith("~")) return [];
  const at = fromRoot ? repoRelativeAt : configuredAt;
  const resolved = at(root, value);
  const tracked = !fromRoot || trackedFromRoot(root, value);
  if (existsSync(resolved) && tracked) {
    if (field.file !== true) return [];
    const wrong = notRegularFile(field, value, resolved);
    return wrong === null ? [] : [wrong];
  }
  return [missingFinding(field, value, field.exists === "required")];
}
