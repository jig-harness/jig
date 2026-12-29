/**
 * TTL auto-reaper for completed `jig worker` run directories under
 * `~/.local/state/jig/workers/<run-id>/`. Preserves runs marked with `--keep`
 * (`.keep` marker file) and never reaps runs whose lease holder is still alive
 * or unverifiable.
 */
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { isMapping } from "../shared/config-layers.ts";
import { swallow } from "../shared/errors.ts";
import { currentMs, parseMs } from "../shared/time.ts";
import { readActiveLeases } from "./leases.ts";
import { reapExpiredSessions, SESSIONS_DIR } from "./session-reuse.ts";
import { workerStateRoot } from "./types.ts";

export const KEEP_MARKER = ".keep";
const SKIP_ENTRIES = new Set(["leases", "telemetry.jsonl", SESSIONS_DIR]);

function parseIsoTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = parseMs(value);
  return Number.isFinite(ms) ? ms : null;
}

function manifestTimestampMs(manifestPath: string): number | null {
  if (!existsSync(manifestPath)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!isMapping(parsed)) return null;
    return (
      parseIsoTimestamp(parsed.finished_at) ??
      parseIsoTimestamp(parsed.started_at)
    );
  } catch (error) {
    swallow(error, "run manifest could not be read during TTL reap");
    return null;
  }
}

function runTimestampMs(runDir: string): number | null {
  const fromManifest = manifestTimestampMs(join(runDir, "manifest.json"));
  if (fromManifest !== null) return fromManifest;
  try {
    return statSync(runDir).mtimeMs;
  } catch (error) {
    swallow(error, "run directory stat failed during TTL reap");
    return null;
  }
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch (error) {
    swallow(error, "run directory vanished while scanning");
    return false;
  }
}

function shouldReapRun(
  runDir: string,
  entry: string,
  activeRunIds: ReadonlySet<string>,
  ttlMs: number,
  nowMs: number,
): boolean {
  if (activeRunIds.has(entry)) return false;
  if (existsSync(join(runDir, KEEP_MARKER))) return false;
  const tsMs = runTimestampMs(runDir);
  return tsMs !== null && nowMs - tsMs > ttlMs;
}

export interface ReapResult {
  reaped: string[];
  kept: string[];
}

/** Reap completed run directories older than `ttlMs`, honoring `.keep` and live leases. */
export function reapExpiredRuns(
  ttlMs: number,
  options: { stateDir?: string; nowMs?: number } = {},
): ReapResult {
  const stateDir = options.stateDir ?? workerStateRoot();
  const nowMs = options.nowMs ?? currentMs();
  const reaped: string[] = [];
  const kept: string[] = [];
  if (!existsSync(stateDir)) return { reaped, kept };
  reapExpiredSessions(stateDir, ttlMs, nowMs);

  const active = readActiveLeases(stateDir, true);
  if (active.unreadable !== undefined) {
    swallow(
      new Error(active.unreadable),
      "skipping TTL reap because worker leases could not be read",
    );
    return { reaped, kept };
  }
  let entries: string[];
  try {
    entries = readdirSync(stateDir);
  } catch (error) {
    swallow(error, "worker state directory could not be scanned for reaping");
    return { reaped, kept };
  }

  for (const entry of entries) {
    if (SKIP_ENTRIES.has(entry) || entry.startsWith(".")) continue;
    const runDir = join(stateDir, entry);
    if (!isDirectory(runDir)) continue;
    if (!shouldReapRun(runDir, entry, active.activeRunIds, ttlMs, nowMs)) {
      kept.push(entry);
      continue;
    }
    try {
      rmSync(runDir, { recursive: true, force: true });
      reaped.push(entry);
    } catch (error) {
      swallow(error, `expired worker run ${entry} could not be removed`);
      kept.push(entry);
    }
  }

  return { reaped, kept };
}
