/**
 * `jig dispatch check [--repo <path>]`: check the configuration a tick reads
 * from a repository with the tick's own readers (`lib/config-check.ts`), for
 * the repository's CI. Each reading the tick would refuse is printed with
 * the tick's sentence, and the command exits 1; a configuration the tick
 * reads whole exits 0. The host's individual priorities file, which a tick
 * reads beside the repository's record, is checked too when it is present,
 * with its references to the record this tree holds: one the tick would
 * refuse blocks objective allocation, so it fails the check. An absent file,
 * as on a CI runner, adds nothing.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { checkConfiguration } from "./lib/config-check.ts";
import {
  localPrioritiesPath,
  readLocalPriorities,
  repositoryReferenceProblem,
  unknownRepositoryProblem,
  unreadableRepositoryProblem,
} from "../shared/priorities/local.ts";
import { originRepo } from "../shared/outbound/github-scope.ts";
import {
  parsePrioritiesRecord,
  PRIORITIES_FILE,
} from "../shared/priorities/record.ts";

/** Exit when the tick would refuse a reading. */
const CHECK_FAILED_EXIT = 1;

/**
 * Text for a line of output: control characters, line breaks included, are
 * written as escapes. A configuration-controlled value can then neither
 * start a workflow command (`::` at the start of a line, or the legacy `##[` marker anywhere in one) nor forge another line.
 */
export function printable(text: string): string {
  return text
    .replace(/[\p{Cc}\u2028\u2029]/gu, (c) => {
      if (c === "\n") return "\\n";
      if (c === "\r") return "\\r";
      if (c === "\t") return "\\t";
      return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
    })
    .replace(/##\[/g, "#\\u0023[");
}

/** Why `root` is not a checkout the check can read, or `null` when it is one. */
function checkoutProblem(root: string): string | null {
  let isDirectory = false;
  try {
    isDirectory = statSync(root).isDirectory();
  } catch {
    // Not there, or not inspectable: both read as no checkout.
  }
  if (!isDirectory) return `${root} is not a directory`;
  if (!existsSync(join(root, ".git"))) return `${root} is not a git checkout`;
  return null;
}

/**
 * Why the host's individual priorities file would block objective
 * allocation: it cannot be used at all, or it references an objective the
 * record in `root` lacks. `null` when it is absent or usable; a usable file
 * is named on standard output.
 */
function localPrioritiesProblem(root: string): string | null {
  const local = readLocalPriorities(localPrioritiesPath());
  if (local.state === "absent") return null;
  if (local.state === "invalid")
    return `${local.why}; it blocks objective allocation on this host`;
  let text: string | null = null;
  let unreadable = `${PRIORITIES_FILE} is absent or unreadable`;
  try {
    text = readFileSync(join(root, PRIORITIES_FILE), "utf8");
  } catch (error) {
    unreadable = `${PRIORITIES_FILE} cannot be read: ${error instanceof Error ? error.message : String(error)}`;
  }
  const parsed = text === null ? null : parsePrioritiesRecord(text);
  let problem: string | null = null;
  if (parsed?.ok === true && parsed.value.level === "repository")
    problem = repositoryReferenceProblem(local, parsed.value);
  else {
    if (parsed?.ok === false) unreadable = parsed.failure.reason;
    else if (parsed?.ok === true)
      unreadable = `${PRIORITIES_FILE} is not a repository record`;
    // The checkout's repository is known by its origin alone.
    const slug = originRepo(root);
    problem =
      slug === null
        ? unknownRepositoryProblem(local, unreadable)
        : unreadableRepositoryProblem(local, slug, unreadable);
  }
  if (problem !== null) return problem;
  console.log(
    `jig dispatch check: the host's individual priorities file ${printable(local.path)} reads (revision ${local.record.revision})`,
  );
  return null;
}

export function checkMain(root: string): number {
  const problem = checkoutProblem(root);
  if (problem !== null) {
    console.error(
      `jig dispatch check: ${printable(problem)}, so there is no configuration to check`,
    );
    return CHECK_FAILED_EXIT;
  }
  const notes: string[] = [];
  const findings = checkConfiguration(root, (message) => notes.push(message));
  const localProblem = localPrioritiesProblem(root);
  if (localProblem !== null)
    console.error(
      `jig dispatch check: host priorities: ${printable(localProblem)}`,
    );
  if (findings.length === 0 && localProblem === null) {
    for (const note of notes) console.log(`jig dispatch check: ${note}`);
    console.log(
      `jig dispatch check: the tick reads the configuration in ${printable(root)} whole: its dispatch section, its tracker and issue facets, and its change-area catalog`,
    );
    return 0;
  }
  for (const finding of findings)
    console.error(
      `jig dispatch check: ${finding.part}: ${printable(finding.message)}`,
    );
  return CHECK_FAILED_EXIT;
}
