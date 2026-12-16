/**
 * Which paths a check's files may be staged at. Each stays inside the
 * directory it is staged in, is written in its one normal form and is no
 * other file's or directory's, so what a check finds at a path is the file
 * that was recorded for it.
 */
import type { StagedFile } from "./contract.ts";

/** The longest name a directory entry may have. */
const NAME_BYTES = 255;

function segmentProblem(path: string, segment: string): string | null {
  const shown = JSON.stringify(path.slice(0, 100));
  if (segment === "" || segment === "." || segment === "..")
    return `the staged path ${shown} is not relative and normalized`;
  // A control character in a name could forge a line of a report.
  if (/[\p{Cc}\\]/u.test(segment))
    return `the staged path ${shown} holds a control character or a backslash`;
  if (Buffer.byteLength(segment) > NAME_BYTES)
    return `the staged path ${shown} has a name longer than ${NAME_BYTES} bytes`;
  return null;
}

/** Every directory above `path`, inside the directory it is staged in. */
function parents(path: string): string[] {
  const segments = path.split("/").slice(0, -1);
  return segments.map((_, at) => segments.slice(0, at + 1).join("/"));
}

/** Why these files cannot be staged beside each other, or `null` when they can. */
export function pathProblem(files: readonly StagedFile[]): string | null {
  const names = new Set<string>();
  const directories = new Set<string>();
  for (const { path } of files) {
    for (const segment of path.split("/")) {
      const problem = segmentProblem(path, segment);
      if (problem !== null) return problem;
    }
    if (names.has(path))
      return `the staged path ${JSON.stringify(path)} is given twice`;
    names.add(path);
    for (const parent of parents(path)) directories.add(parent);
  }
  const both = [...names].find((name) => directories.has(name));
  return both === undefined
    ? null
    : `the staged path ${JSON.stringify(both)} is both a file and a directory`;
}
