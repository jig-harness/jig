// Scope: the minimal launcher's copies on this machine, under
// `<jig home>/harness/launcher/<digest>`. The `jig` command runs one, never the
// plugin cache or a checkout, so a plugin update or a branch change cannot
// change what starts the harness. Each folder is named by what it holds: an
// install writes the new one whole beside the copy in use, and the command's
// script, replaced in one rename, is what selects it.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { errnoCode, swallow } from "../../../plugin/shared/errors.ts";
import { dirname, join } from "node:path";
import { LAUNCHER_SOURCES } from "./launcher-sources.ts";
import { harnessDir } from "./record.ts";

/** The name an unfinished copy carries; the next install removes it. */
const STAGING = ".staging-";

/** The launcher's files, relative to the copy's directory. */
export const LAUNCHER_FILES: readonly string[] = Object.keys(LAUNCHER_SOURCES);

/** The file the `jig` command starts. */
export const LAUNCHER_ENTRY = "plugin/runtime/standalone-harness.ts";

/** The startup configuration the launcher is started with: none from a checkout. */
export const LAUNCHER_CONFIG = "plugin/runtime/bunfig.toml";

/** The digest that names the copy of this harness's launcher files. */
const digest = (): string =>
  createHash("sha256")
    .update(JSON.stringify(Object.entries(LAUNCHER_SOURCES).sort()))
    .digest("hex")
    .slice(0, 16);

/** The folder that holds the launcher copies of the Jig home `home`. */
export const launcherRoot = (home: string): string =>
  join(harnessDir(home), "launcher");

/** Where this harness's launcher copy is in the Jig home `home`. */
export const launcherDirectory = (home: string): string =>
  join(launcherRoot(home), digest());

/** The files of the copy in `directory` that differ from this harness's, a missing one included. */
export function staleLauncherFiles(directory: string): string[] {
  return LAUNCHER_FILES.filter((name) => {
    try {
      return (
        readFileSync(join(directory, name), "utf8") !== LAUNCHER_SOURCES[name]
      );
    } catch (error) {
      swallow(error, "a launcher file that cannot be read counts as stale");
      return true;
    }
  });
}

/** Writes one launcher file whole beside its target, then renames it over the target. */
function writeLauncherFile(target: string, contents: string): void {
  mkdirSync(dirname(target), { recursive: true });
  const temporary = join(
    dirname(target),
    `.jig-${process.pid}-${randomUUID()}.tmp`,
  );
  let created = false;
  try {
    writeFileSync(temporary, contents, { flag: "wx", mode: 0o444 });
    created = true;
    renameSync(temporary, target);
  } finally {
    if (created) rmSync(temporary, { force: true });
  }
}

/** Whether the directory is there as a folder. */
function directoryPresent(directory: string): boolean {
  try {
    return statSync(directory).isDirectory();
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw error;
  }
}

/**
 * Writes this harness's copy whole: a new copy under a staging name first,
 * then one rename. A copy already there holds damaged files, so each file is
 * rewritten under its own staging name and renamed over it, without removing
 * the directory a start may be reading.
 */
export function writeLauncherCopy(home: string): void {
  const directory = launcherDirectory(home);
  const root = launcherRoot(home);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!directoryPresent(directory)) {
    const staged = mkdtempSync(join(root, STAGING));
    try {
      for (const name of LAUNCHER_FILES)
        writeLauncherFile(join(staged, name), LAUNCHER_SOURCES[name] ?? "");
      chmodSync(staged, 0o700);
      renameSync(staged, directory);
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
    return;
  }
  chmodSync(directory, 0o700);
  for (const name of LAUNCHER_FILES)
    writeLauncherFile(join(directory, name), LAUNCHER_SOURCES[name] ?? "");
}

/** Removes unfinished copies; a complete earlier copy stays for a start already reading it. */
export function removeUnfinishedLauncherCopies(home: string): void {
  const root = launcherRoot(home);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return;
    throw error;
  }
  for (const name of names)
    if (name.startsWith(STAGING))
      rmSync(join(root, name), { recursive: true, force: true });
}
