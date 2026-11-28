import { readFileSync } from "node:fs";
import type { SchedulerSnapshot } from "./scheduler.ts";

/**
 * The launchd job file a snapshot saved, when the file on disk still holds
 * exactly those bytes (so a removal never changed it), else `null`.
 */
export function unchangedLaunchdFile(
  snapshot: SchedulerSnapshot,
): string | null {
  const [path] = Object.keys(snapshot.files);
  if (snapshot.scheduler !== "launchd" || !snapshot.active || !path)
    return null;
  const kept = snapshot.undecoded?.[path] ?? snapshot.files[path];
  if (kept == null) return null;
  try {
    return Buffer.from(kept).equals(readFileSync(path)) ? path : null;
  } catch {
    return null;
  }
}
