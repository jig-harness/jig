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
 * file last written before it holds nothing the window counts. A listing
 * never looks complete when it is not: a directory that does not open or
 * read to its end, and a file whose time cannot be read for any reason but
 * its absence, are reported as unread with their cause, the listing goes on
 * past them, and a listing that reaches its bound on entries says so.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { attempt, ok, type Outcome } from "../outcome.ts";
import { currentMs, isoFromMs } from "../time.ts";
import type { DirectoryWalk, NotSupplied, SessionListing } from "./port.ts";

/** The most directory entries one account's listing reads. */
const MOST_SESSION_ENTRIES = 500_000;

/** A session id as both programs name their files: a UUID. */
const UUID =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const SESSION_FILE = new RegExp(`^(${UUID})\\.jsonl$`);
const SESSION_DIR = new RegExp(`^${UUID}$`);
const ROLLOUT = new RegExp(`^rollout-.*-(${UUID})\\.jsonl$`);

const DAY_MS = 86_400_000;

/** A listing being built: what it found, what it could not read, whether it hit its bound. */
class Lister {
  readonly listing: SessionListing = {
    files: [],
    unread: [],
    truncated: false,
  };
  private entries = 0;
  private readonly walk: DirectoryWalk;
  private readonly sinceMs: number;
  private readonly most: number;
  constructor(walk: DirectoryWalk, sinceMs: number, most: number) {
    this.walk = walk;
    this.sinceMs = sinceMs;
    this.most = most;
  }

  /** Walk `dir`, handing each entry on; a directory that does not read is recorded and the listing goes on. */
  list(dir: string, onEntry: (name: string, isDir: boolean) => void): void {
    const read = this.walk(dir, (entry) => {
      if (++this.entries > this.most) {
        this.listing.truncated = true;
        return false;
      }
      onEntry(entry.name, entry.isDirectory());
      return true;
    });
    if (!read)
      this.listing.unread.push({
        path: dir,
        cause: "the directory could not be opened or read to its end",
      });
  }

  /** Add `path` under `session` when it was written since the window's start; a time that does not read, but for a file gone since, is recorded as unread. */
  add(path: string, session: string): void {
    const stat = attempt("unreadable", "its time could not be read", () =>
      statSync(path),
    );
    if (stat.ok) {
      if (stat.value.mtimeMs >= this.sinceMs)
        this.listing.files.push({ session, path });
      return;
    }
    const code = (stat.failure.cause as NodeJS.ErrnoException | undefined)
      ?.code;
    if (code !== "ENOENT")
      this.listing.unread.push({ path, cause: stat.failure.reason });
  }
}

/** Claude Code's session files under `configDir` written at or after `sinceMs`. */
export function claudeCodeSessionFiles(
  configDir: string,
  sinceMs: number,
  walk: DirectoryWalk,
  most = MOST_SESSION_ENTRIES,
): Outcome<SessionListing, NotSupplied> {
  const lister = new Lister(walk, sinceMs, most);
  const root = join(configDir, "projects");
  lister.list(root, (projectName, isProject) => {
    if (!isProject) return;
    const project = join(root, projectName);
    lister.list(project, (name, isDir) => {
      const file = SESSION_FILE.exec(name);
      if (!isDir && file !== null)
        lister.add(join(project, name), (file[1] as string).toLowerCase());
      else if (isDir && SESSION_DIR.test(name)) {
        const subagents = join(project, name, "subagents");
        lister.list(subagents, (agent, agentIsDir) => {
          if (!agentIsDir && agent.endsWith(".jsonl"))
            lister.add(join(subagents, agent), name.toLowerCase());
        });
      }
    });
  });
  return ok(lister.listing);
}

/** The `YYYY/MM/DD` day directories from `sinceMs`'s day, less one, to `untilMs`'s, plus one. */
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
  most = MOST_SESSION_ENTRIES,
): Outcome<SessionListing, NotSupplied> {
  const lister = new Lister(walk, sinceMs, most);
  const read = (dir: string) =>
    lister.list(dir, (name, isDir) => {
      const rollout = ROLLOUT.exec(name);
      if (!isDir && rollout !== null)
        lister.add(join(dir, name), (rollout[1] as string).toLowerCase());
    });
  for (const day of codexDays(sinceMs, untilMs))
    read(join(configDir, "sessions", day));
  read(join(configDir, "archived_sessions"));
  return ok(lister.listing);
}
