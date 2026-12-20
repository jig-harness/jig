// Scope: the minimal launcher's copy on this machine, under
// `<jig home>/harness/launcher`. The `jig` command runs it, never the plugin
// cache or a checkout, so a plugin update or a branch change cannot change
// what starts the harness. An install writes the copy whole: staged beside it,
// then swapped in, so a failure keeps the earlier copy.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { swallow } from "../../../plugin/shared/errors.ts";
import { dirname, join } from "node:path";
import { LAUNCHER_SOURCES } from "./launcher-sources.ts";
import { harnessDir } from "./record.ts";

/** The name an unfinished copy carries, which the installer's own clean-up removes. */
const STAGING = ".staging-launcher-";

/** The launcher's files, relative to the copy's directory. */
export const LAUNCHER_FILES: readonly string[] = Object.keys(LAUNCHER_SOURCES);

/** The file the `jig` command starts. */
export const LAUNCHER_ENTRY = "plugin/runtime/standalone-harness.ts";

/** The startup configuration the launcher is started with: none from a checkout. */
export const LAUNCHER_CONFIG = "plugin/runtime/bunfig.toml";

/** Where the launcher copy of the Jig home `home` is. */
export const launcherDirectory = (home: string): string =>
  join(harnessDir(home), "launcher");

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
 * Writes the copy whole. Every file is written under a staging name first;
 * the directory is swapped in only when all are there, and the earlier one is
 * put back if the swap fails.
 */
export function writeLauncherCopy(home: string): void {
  const directory = launcherDirectory(home);
  mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
  const staged = mkdtempSync(join(dirname(directory), STAGING));
  const earlier = `${staged}.earlier`;
  try {
    for (const name of LAUNCHER_FILES) {
      const target = join(staged, name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, LAUNCHER_SOURCES[name] ?? "", { mode: 0o444 });
    }
    chmodSync(staged, 0o700);
    let hadEarlier = true;
    try {
      renameSync(directory, earlier);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      hadEarlier = false;
    }
    try {
      renameSync(staged, directory);
    } catch (error) {
      if (hadEarlier) renameSync(earlier, directory);
      throw error;
    }
  } finally {
    rmSync(staged, { recursive: true, force: true });
    rmSync(earlier, { recursive: true, force: true });
  }
}
