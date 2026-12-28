import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// These programs flush thousands of times and model what a flush does, so their
// files need no real disk.
const memory = "/dev/shm";
const parent = existsSync(memory) ? memory : tmpdir();

/** Run a program of this directory as `<program> <what> <new directory>`, and
 * give what it prints as JSON. */
export async function outcomeOf(program: string, what: string) {
  const root = mkdtempSync(join(parent, "jig-recovery-log-"));
  try {
    const path = join(import.meta.dirname, program);
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--no-env-file", path, what, root],
      { timeout: 100_000 },
    );
    return JSON.parse(stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
