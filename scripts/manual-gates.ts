// Manual gates use the same local area plan as review and drive. Execute
// only built-in stages, never shell commands read from a branch's catalog.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveBaseRef } from "../lib/base-ref.ts";
import { repoFiles } from "../lib/files.ts";
import { swallow } from "../plugin/shared/errors.ts";
import {
  deepestProfile,
  profileOf,
} from "../plugin/shared/change-areas/catalog.ts";
import {
  changedFilesFromWorktree,
  defaultGitRunner,
} from "../plugin/shared/change-areas/resolve.ts";
import {
  areasOf,
  MAX_TEST_COMMAND_PATHS_LENGTH,
  outermost,
  ownTestDirs,
  selectsDeepest,
  TEST_PATH,
} from "./area-validation.ts";
import { manualPlanChange, validDocument } from "./change-areas.ts";
import {
  fileReader,
  TEST_FILE,
  testReach,
  testStartupFiles,
} from "./test-reach.ts";

type Selection =
  | { full: true; reason: string }
  | { full: false; areas: string[]; paths: string[]; quick: boolean };

const EXECUTABLE = /\.[cm]?[jt]sx?$/;
const TEST_STARTUP_CONFIG = new Set([
  "package.json",
  "bunfig.toml",
  "scripts/test.ts",
]);

// Bun also accepts preloads from BUN_OPTIONS. They are outside the
// repository startup graph, so selecting paths while one is present could
// omit tests that load the changed file before their own module runs.
export function hasInheritedPreload(
  env: Record<string, string | undefined>,
): boolean {
  return /(?:^|\s)(?:--preload(?:[=\s]|$)|-r(?:\s|$))/.test(
    env.BUN_OPTIONS ?? "",
  );
}

function manualSelection(
  root: string,
  skipped: string[],
  env: Record<string, string | undefined>,
): Selection {
  const base = resolveBaseRef(root, env);
  const files = changedFilesFromWorktree(base, (args) =>
    defaultGitRunner(["-C", root, ...args]),
  );
  if (!files.length)
    return { full: true, reason: `no changes against ${base}` };
  const doc = validDocument(root);
  const deepest = deepestProfile(doc);
  // The planner derives its checks from the declared profiles and throws
  // without one; keep the run full and name that reason before planning.
  if (deepest === undefined)
    return { full: true, reason: "the catalog declares no validation profile" };
  const { validation, unmatched } = manualPlanChange(files, doc);
  if (unmatched.length)
    return { full: true, reason: "the change has paths outside the catalog" };
  if (selectsDeepest(validation, doc))
    return { full: true, reason: `the change selects the ${deepest} profile` };
  // Each executable file is judged by the areas its own paths match, the
  // same direct ownership the untested-file rule reads: a generator's source
  // seeds its area for the generator's check, not as the file's test owner.
  // An executable with no direct owner also needs the full run.
  const documentationOnly = (file: string) => {
    const owners = areasOf(file.replaceAll("\\", "/"), doc);
    return owners.every((id) => {
      const area = doc.areas[id];
      return area !== undefined && profileOf(area, doc) === "docs";
    });
  };
  if (
    files.some(
      (file) =>
        EXECUTABLE.test(file) &&
        !TEST_FILE.test(file) &&
        documentationOnly(file),
    )
  )
    return {
      full: true,
      reason: "an executable file has only documentation coverage",
    };
  if (files.some((file) => TEST_STARTUP_CONFIG.has(file)))
    return { full: true, reason: "the change affects test startup" };
  if (hasInheritedPreload(env))
    return { full: true, reason: "test startup has an inherited preload" };

  // Include separate suites locally. CI runs them in their own jobs.
  const areas = validation.sourceAreas;
  const dirs = outermost(areas.flatMap((id) => ownTestDirs(doc.areas[id])));
  const tracked = repoFiles(root);
  const read = fileReader(root);
  // Startup detection sees the complete change set. A deleted startup
  // dependency is intentionally unreadable, which makes this fail closed.
  const startup = testStartupFiles([...new Set([...tracked, ...files])], read);
  if (startup === undefined || files.some((file) => startup.includes(file)))
    return { full: true, reason: "the change affects test startup" };
  // The tests the change reaches outside those directories, by the same
  // reverse-dependency walk CI's test legs use, a changed test among them.
  const present = tracked.filter((path) => existsSync(join(root, path)));
  const extra = testReach(files, present, read).tests.filter(
    (path) => !dirs.some((dir) => path.startsWith(dir)),
  );
  const ignore = skipped.map((pattern) => new Bun.Glob(pattern));
  const paths = [...dirs, ...extra]
    .filter((path) => !ignore.some((glob) => glob.match(path)))
    .map((path) => `./${path}`);
  if (
    paths.some((path) => !TEST_PATH.test(path)) ||
    paths.join(" ").length > MAX_TEST_COMMAND_PATHS_LENGTH
  )
    return { full: true, reason: "cannot safely pass the selected test paths" };
  return {
    full: false,
    areas,
    paths,
    quick: validation.profiles.every((p) => p === "docs"),
  };
}

export function manualScope(
  root: string,
  skipped: string[],
  env: Record<string, string | undefined> = process.env,
): Selection {
  try {
    return manualSelection(root, skipped, env);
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
