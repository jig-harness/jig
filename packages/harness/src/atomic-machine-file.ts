import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { renameWithRetry } from "../../../plugin/shared/rename-with-retry.ts";

/** Publishes a complete machine file from private staging on the same filesystem. */
export function writeMachineFile(
  path: string,
  text: string,
  mode: number,
): void {
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, ".jig-write-"));
  try {
    const staged = join(dir, "file");
    writeFileSync(staged, text, { flag: "wx", mode });
    renameWithRetry(staged, path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
