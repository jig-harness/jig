/**
 * Where Claude Code and Codex keep the session files a `telemetry` reader
 * reads (`port.ts`), listed from an account's directory through the
 * caller's bounded walk, newest writes only:
 *
 * - **Claude Code**: `projects/<project>/<session>.jsonl`, and a session's
 *   subagents' files under `projects/<project>/<session>/subagents/`, which
 *   count toward the session that started them.
 * - **Codex**: `sessions/<year>/<month>/<day>/rollout-…-<session>.jsonl`, by
 *   the day each started, and `archived_sessions/`.
 *
 * A file is listed when it was written at or after the window's start: a
 * file last written before it holds nothing the window counts.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { attempt, ok, type Outcome } from "../outcome.ts";
import { currentMs, isoFromMs } from "../time.ts";
import type { DirectoryWalk, NotSupplied, SessionFile } from "./port.ts";

/** The most directory entries one account's listing reads. */
const MOST_ENTRIES = 500_000;

/** A session id as both programs name their files: a UUID. */
const UUID =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const SESSION_FILE = new RegExp(`^(${UUID})\\.jsonl$`);
const SESSION_DIR = new RegExp(`^${UUID}$`);
const ROLLOUT = new RegExp(`^rollout-.*-(${UUID})\\.jsonl$`);

const DAY_MS = 86_400_000;

/** Whether `path` was written at or after `sinceMs`. */
function writtenSince(path: string, sinceMs: number): boolean {
  // A file gone since it was listed has nothing to read.
  const stat = attempt("gone", "the file is gone", () => statSync(path));
  return stat.ok && stat.value.mtimeMs >= sinceMs;
}

/** A walk that stops every listing once `MOST_ENTRIES` entries were read. */
function bounded(walk: DirectoryWalk): DirectoryWalk {
  let entries = 0;
  return (dir, onEntry) =>
    walk(dir, (entry) => ++entries <= MOST_ENTRIES && onEntry(entry));
}

/** Claude Code's session files under `configDir` written at or after `sinceMs`. */
export function claudeCodeSessionFiles(
  configDir: string,
  sinceMs: number,
  walk: DirectoryWalk,
): Outcome<SessionFile[], NotSupplied> {
  const found: SessionFile[] = [];
  const list = bounded(walk);
  const root = join(configDir, "projects");
  const subagents = (project: string, session: string) => {
    const dir = join(project, session, "subagents");
    list(dir, (entry) => {
      const path = join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".jsonl"))
        if (writtenSince(path, sinceMs)) found.push({ session, path });
      return true;
    });
  };
  list(root, (projectEntry) => {
    if (!projectEntry.isDirectory()) return true;
    const project = join(root, projectEntry.name);
    return list(project, (entry) => {
      const file = SESSION_FILE.exec(entry.name);
      if (entry.isFile() && file !== null) {
        const path = join(project, entry.name);
        if (writtenSince(path, sinceMs))
          found.push({ session: (file[1] as string).toLowerCase(), path });
      } else if (entry.isDirectory() && SESSION_DIR.test(entry.name))
        subagents(project, entry.name.toLowerCase());
      return true;
    });
  });
  return ok(found);
}

/** The `YYYY/MM/DD` day directories from `sinceMs`'s day, less one, to today's, plus one. */
function codexDays(sinceMs: number, untilMs: number): string[] {
  const days: string[] = [];
  for (let at = sinceMs - DAY_MS; at <= untilMs + DAY_MS; at += DAY_MS) {
    const [year, month, day] = isoFromMs(at).slice(0, 10).split("-");
    days.push(join(year as string, month as string, day as string));
  }
  return [...new Set(days)];
}

/** Codex's rollouts under `configDir` written at or after `sinceMs`. */
export function codexSessionFiles(
  configDir: string,
  sinceMs: number,
  walk: DirectoryWalk,
  untilMs = currentMs(),
): Outcome<SessionFile[], NotSupplied> {
  const found: SessionFile[] = [];
  const list = bounded(walk);
  const read = (dir: string) =>
    list(dir, (entry) => {
      const rollout = ROLLOUT.exec(entry.name);
      if (entry.isFile() && rollout !== null) {
        const path = join(dir, entry.name);
        if (writtenSince(path, sinceMs))
          found.push({ session: (rollout[1] as string).toLowerCase(), path });
      }
      return true;
    });
  for (const day of codexDays(sinceMs, untilMs))
    read(join(configDir, "sessions", day));
  read(join(configDir, "archived_sessions"));
  return ok(found);
}
