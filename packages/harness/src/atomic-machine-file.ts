import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { renameWithRetry } from "../../../plugin/shared/rename-with-retry.ts";
import { syncPath } from "./switch/durable.ts";

/** How the folder of an unfinished write begins. */
export const STAGING_PREFIX = ".jig-write-";

/** Publishes a complete machine file from private staging on the same filesystem, and has it on the disk before the caller goes on. */
export function writeMachineFile(
  path: string,
  text: string,
  mode: number,
): void {
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, STAGING_PREFIX));
  try {
    const staged = join(dir, "file");
    writeFileSync(staged, text, { flag: "wx", mode });
    syncPath(staged);
    renameWithRetry(staged, path);
    syncPath(parent);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
