// Scope: the minimal launcher's copies on this machine, under
// `<jig home>/harness/launcher/<digest>`. The `jig` command runs one, never the
// plugin cache or a checkout, so a plugin update or a branch change cannot
// change what starts the harness. Each folder is named by what it holds: an
// install writes the new one whole beside the copy in use, and the command's
// script, replaced in one rename, is what selects it.
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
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

/**
 * Writes this harness's copy whole: every file under a staging name first,
 * then one rename. A copy already there holds damaged files, so it goes first.
 */
export function writeLauncherCopy(home: string): void {
  const directory = launcherDirectory(home);
  const root = launcherRoot(home);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const staged = mkdtempSync(join(root, STAGING));
  try {
    for (const name of LAUNCHER_FILES) {
      const target = join(staged, name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, LAUNCHER_SOURCES[name] ?? "", { mode: 0o444 });
    }
    chmodSync(staged, 0o700);
    rmSync(directory, { recursive: true, force: true });
    renameSync(staged, directory);
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

/** Removes every copy but those in `keep`, an unfinished one included. */
export function pruneLauncherCopies(
  home: string,
  keep: readonly string[],
): void {
  const root = launcherRoot(home);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    const path = join(root, name);
    if (!keep.includes(path)) rmSync(path, { recursive: true, force: true });
  }
}
