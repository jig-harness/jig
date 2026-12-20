/**
 * The launcher copy behind the `jig` command on `PATH`: its files, the
 * command that runs them, and the guard that puts the previous files back
 * when a replacement fails.
 */
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { failed, ok, type Outcome } from "../shared/outcome.ts";
import { installedEntry, outsideCheckout } from "./launcher.ts";

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function readOptional(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
/**
 * The agent tools the launcher may ask for the installed plugin copy, by the
 * absolute path found now: a program inside a checkout is never recorded.
 */
export function pluginPrograms(): { claude?: string; codex?: string } {
  const programs: { claude?: string; codex?: string } = {};
  for (const name of ["claude", "codex"] as const) {
    const program = Bun.which(name);
    if (program && outsideCheckout(program)) programs[name] = program;
  }
  return programs;
}
/**
 * Fails an install whose job could not find the plugin it would run: the
 * scheduler reports a job's failures where nobody reads them.
 */
export async function checkLauncherResolves(): Promise<
  Outcome<void, "unresolved">
> {
  try {
    await installedEntry(pluginPrograms());
    return ok(undefined);
  } catch (error) {
    return failed("unresolved", reasonOf(error), error);
  }
}
/**
 * The files of a launcher copy: the release check the launcher imports, the
 * launcher, and its trusted startup file. They are replaced in this order, so
 * the launcher never lands before what it imports.
 */
const LAUNCHER_FILES = ["released-copy.ts", "launcher.ts", "bunfig.toml"];
/**
 * Replaces the launcher, its release check and its trusted startup file in
 * `directory`. All are copied beside their targets before any is replaced, so
 * a failed copy leaves the previous files in place.
 */
export function installLauncher(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const staged = LAUNCHER_FILES.map((name) => ({
    source: join(import.meta.dir, name),
    target: join(directory, name),
    temporary: join(directory, `${name}.${process.pid}.tmp`),
  }));
  try {
    for (const file of staged) copyFileSync(file.source, file.temporary);
    for (const file of staged) renameSync(file.temporary, file.target);
  } finally {
    for (const file of staged) rmSync(file.temporary, { force: true });
  }
}
/**
 * The launcher files in `directory` that differ from this copy's (`source`),
 * a missing one included: what `installLauncher` would replace.
 */
export function staleLauncherFiles(
  directory: string,
  source: string = import.meta.dir,
): string[] {
  return LAUNCHER_FILES.filter(
    (name) =>
      readOptional(join(directory, name)) !==
      readFileSync(join(source, name), "utf8"),
  );
}
/**
 * The command that runs the launcher installed in `directory`, up to the
 * `--` after which the installed `jig.ts` arguments follow: Bun and the agent
 * tools by their absolute paths, the ones found now unless given (a refresh
 * keeps the ones a job recorded).
 */
export function launcherCommand(
  directory: string,
  programs: { claude?: string; codex?: string } = pluginPrograms(),
  bun: string = realpathSync(process.execPath),
): string[] {
  return [
    bun,
    "--no-env-file",
    `--config=${join(directory, "bunfig.toml")}`,
    join(directory, "launcher.ts"),
    ...Object.entries(programs).map(
      ([name, program]) => `--${name}=${program}`,
    ),
    "--",
  ];
}
/** The launcher files in `directory` as they are now, `null` for one that is missing. */
export function launcherSnapshotIn(
  directory: string,
): Record<string, string | null> {
  return Object.fromEntries(
    LAUNCHER_FILES.map((name) => {
      const path = join(directory, name);
      return [path, readOptional(path)];
    }),
  );
}
/**
 * Runs `write`, which replaces the launcher files in `directory`; a failure
 * puts back `previous` (what `launcherSnapshotIn` saw before), and its
 * reason says when that could not be done.
 */
export function guardLauncher(
  directory: string,
  previous: Record<string, string | null>,
  write: () => void,
): Outcome<void, "not-written"> {
  try {
    write();
    return ok(undefined);
  } catch (error) {
    try {
      restoreLauncher(previous, directory);
    } catch (restoring) {
      return failed(
        "not-written",
        `${reasonOf(error)}; the previous launcher copy was not restored: ${reasonOf(restoring)}`,
        error,
      );
    }
    return failed("not-written", reasonOf(error), error);
  }
}
/** Puts back the launcher files the snapshot saw, each staged then renamed. */
function restoreLauncher(
  launcher: Record<string, string | null>,
  directory: string,
): void {
  const entries = Object.entries(launcher);
  if (entries.every(([, text]) => text === null)) {
    rmSync(directory, { recursive: true, force: true });
    return;
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = (path: string) => `${path}.${process.pid}.tmp`;
  try {
    for (const [path, text] of entries)
      if (text !== null) writeFileSync(temporary(path), text, { mode: 0o600 });
    for (const [path, text] of entries)
      if (text === null) rmSync(path, { force: true });
      else renameSync(temporary(path), path);
  } finally {
    for (const [path] of entries) rmSync(temporary(path), { force: true });
  }
}
export function installedScript(script: string): boolean {
  return outsideCheckout(script);
}
