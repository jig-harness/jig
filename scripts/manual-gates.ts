// Manual gates use the same local area plan as review and drive. Execute
// only built-in stages, never shell commands read from a branch's catalog.
import { repoFiles } from "../lib/files.ts";
import { swallow } from "../plugin/shared/errors.ts";
import {
  changedFilesFromWorktree,
  defaultGitRunner,
} from "../plugin/skills/change-areas/scripts/lib/resolve.ts";
import {
  MAX_TEST_PATHS_LENGTH,
  outermost,
  ownTestDirs,
  runsWholeSuite,
  TEST_PATH,
} from "./area-validation.ts";
import { planChange, validDocument } from "./change-areas.ts";
import { fileReader, runnableTests } from "./test-reach.ts";

type Selection =
  | { full: true; reason: string }
  | { full: false; areas: string[]; paths: string[]; quick: boolean };

function manualSelection(root: string, skipped: string[]): Selection {
  const files = changedFilesFromWorktree("origin/main", (args) =>
    defaultGitRunner(["-C", root, ...args]),
  );
  if (!files.length)
    return { full: true, reason: "no changes against origin/main" };
  const doc = validDocument(root);
  const tracked = repoFiles(root);
  const read = fileReader(root);
  const { validation, matrix } = planChange(files, doc, tracked, read);
  if (runsWholeSuite(matrix))
    return { full: true, reason: "the change requires the whole suite" };

  // Include separate suites locally. CI runs them in their own jobs.
  const areas = validation.sourceAreas;
  const dirs = outermost(areas.flatMap((id) => ownTestDirs(doc.areas[id])));
  const changed = new Set(files);
  const extra = runnableTests(tracked, read).filter(
    (path) => changed.has(path) && !dirs.some((dir) => path.startsWith(dir)),
  );
  const ignore = skipped.map((pattern) => new Bun.Glob(pattern));
  const paths = [...dirs, ...extra]
    .filter((path) => !ignore.some((glob) => glob.match(path)))
    .map((path) => `./${path}`);
  if (
    paths.some((path) => !TEST_PATH.test(path)) ||
    paths.join(" ").length > MAX_TEST_PATHS_LENGTH
  )
    return { full: true, reason: "cannot safely pass the selected test paths" };
  return {
    full: false,
    areas,
    paths,
    quick: validation.profiles.every((p) => p === "docs"),
  };
}

export function manualScope(root: string, skipped: string[]): Selection {
  try {
    return manualSelection(root, skipped);
  } catch (error) {
    swallow(error, "manual gate selection failed, running the full suite");
    // The catalog gate still reports malformed configuration. A partial
    // checkout or missing base must never look like a documentation edit.
    return {
      full: true,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
