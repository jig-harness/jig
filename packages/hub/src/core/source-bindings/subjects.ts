// Scope: the sources a binding covers and where the registry keeps each
// one's record. Keys are stable IDs, never names, so renaming a source or its
// owner keeps its binding; every ID is checked before it becomes part of a
// path, so a key can never leave its directory.
import { sha256Hex } from "./digest.ts";

export interface RepositorySubject {
  kind: "repository";
  forgeId: string;
  /** The stable ID of the forge namespace (organization or user) that owns the repository. */
  ownerId: string;
  repoId: string;
}

/** A whole tracker namespace: a tracker item is verified through it. */
export interface TrackerSubject {
  kind: "tracker";
  trackerInstanceId: string;
  trackerNamespace: string;
}

export type SourceSubject = RepositorySubject | TrackerSubject;

/** The registry's namespace-level declaration for repositories. */
export const ORG_DEFAULT_PATH = "org-default.json";

/** The root path where the latest signed registry checkpoint lives. */
export const CHECKPOINT_PATH = "checkpoint.json";

/** Root files holding a split checkpoint's numbered fragments. */
export const CHECKPOINT_PART_PREFIX = "checkpoint-part-";

/** The directories that hold the subjects' records. */
export const RECORD_DIRECTORIES = ["repos", "trackers"] as const;

/** Whether the registry keeps its own state at `path`, where an adapter accepts nothing but a regular file. */
export function isRegistryPath(path: string): boolean {
  return (
    path === ORG_DEFAULT_PATH ||
    path === CHECKPOINT_PATH ||
    path.startsWith(CHECKPOINT_PART_PREFIX) ||
    RECORD_DIRECTORIES.some(
      (directory) => path === directory || path.startsWith(`${directory}/`),
    )
  );
}

const MAX_ID_LENGTH = 256;

const SUBJECT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  repository: ["forgeId", "ownerId", "repoId"],
  tracker: ["trackerInstanceId", "trackerNamespace"],
};

/** C0 and C1 control characters and DEL: none may appear in an ID or a branch. */
function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/** Why `value` cannot be an ID in a registry key, or null when it can. */
export function idProblem(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0)
    return "is not a non-empty string";
  if (value.length > MAX_ID_LENGTH)
    return `is longer than ${MAX_ID_LENGTH} characters`;
  if (value.includes("/") || value.includes("\\"))
    return "holds a path separator";
  if (value.includes("..")) return 'holds ".."';
  return hasControl(value) ? "holds a control character" : null;
}

/**
 * Why `value` cannot name a branch, or null when it can. The rules are
 * `git check-ref-format --branch`'s, so revision syntax (`main~1`, `main^`,
 * `main@{1}`) never names another commit.
 */
export function branchProblem(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0)
    return "is not a non-empty string";
  if (value.length > MAX_ID_LENGTH)
    return `is longer than ${MAX_ID_LENGTH} characters`;
  if (hasControl(value) || /[\s~^:?*[\\]|\.\.|@\{/.test(value))
    return 'holds a control character, whitespace, "..", "@{" or one of ~ ^ : ? * [ \\';
  return value === "@" ||
    /^[-/]|\/$|\/\/|(?:^|\/)\.|\.lock(?:\/|$)|\.$/.test(value)
    ? "is not a valid branch name"
    : null;
}

/** Why `subject` is not a source the registry can key, or null when it is. */
export function subjectProblem(subject: unknown): string | null {
  const kind =
    typeof subject === "object" && subject !== null && "kind" in subject
      ? String(subject.kind)
      : "";
  const fields = Object.hasOwn(SUBJECT_FIELDS, kind)
    ? SUBJECT_FIELDS[kind]
    : undefined;
  if (fields === undefined) return "names no known kind of source";
  for (const field of fields) {
    const problem = idProblem((subject as Record<string, unknown>)[field]);
    if (problem !== null) return `${field} ${problem}`;
  }
  return null;
}

/**
 * The registry path of `subject`'s record: `repos/<repoId>.json`, or
 * `trackers/<hash>.json` with the SHA-256 of the tracker instance and
 * namespace IDs joined by a newline (neither may hold one).
 */
export async function registryPath(subject: SourceSubject): Promise<string> {
  if (subject.kind === "repository") return `repos/${subject.repoId}.json`;
  const hash = await sha256Hex(
    `${subject.trackerInstanceId}\n${subject.trackerNamespace}`,
  );
  return `trackers/${hash}.json`;
}

/** One string per distinct subject, for removing duplicates. */
export function subjectKey(subject: SourceSubject): string {
  return JSON.stringify(
    subject.kind === "repository"
      ? [subject.kind, subject.forgeId, subject.ownerId, subject.repoId]
      : [subject.kind, subject.trackerInstanceId, subject.trackerNamespace],
  );
}
