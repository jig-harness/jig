import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Backdate the fixture's HEAD entries without changing the commit history. */
export function ageHeadReflog(admin: string, epochSeconds: number): void {
  const log = join(admin, "logs", "HEAD");
  const seconds = Math.floor(epochSeconds);
  const entries = readFileSync(log, "utf8");
  writeFileSync(
    log,
    entries.replace(/^(.*?>) [0-9]+ ([+-][0-9]{4}\t)/gm, `$1 ${seconds} $2`),
  );
}
