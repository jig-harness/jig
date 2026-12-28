// Builds the broken disk of `full-disk.c` and runs programs of this directory
// with it loaded.
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";

// The full disk replaces functions of the C library, and finds the name of an
// open file in /proc.
export const compiler = process.platform === "linux" ? Bun.which("cc") : null;

/** Give the path of the library, which is there when there is a compiler. */
export function buildFullDisk(directory: string): string {
  const disk = join(directory, "full-disk.so");
  if (compiler === null) return disk;
  const source = join(import.meta.dirname, "full-disk.c");
  const built = Bun.spawnSync(
    [compiler, "-shared", "-fPIC", "-o", disk, source, "-ldl"],
    { timeout: 30_000 },
  );
  expectSpawnExit(built, 0, "cc");
  return disk;
}

/** Run a program of this directory with the broken disk loaded, and give what it
 * prints as JSON. */
export async function outcomeOn<T>(
  { directory, disk }: { readonly directory: string; readonly disk: string },
  program: string,
  ...what: string[]
): Promise<T> {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dirname, program),
      ...what,
      directory,
      disk,
    ],
    {
      env: { ...process.env, LD_PRELOAD: disk },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 100_000,
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expectSpawnExit({ exitCode, stdout, stderr }, 0, what.join("-"));
  return JSON.parse(stdout);
}
