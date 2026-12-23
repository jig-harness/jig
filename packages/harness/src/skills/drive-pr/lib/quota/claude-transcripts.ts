/**
 * The transcript walks behind the Claude quota adapter's detection: the
 * by-name lookup of one session's own transcripts (`sessionFiles`) and the
 * mtime-bounded candidate walk over every recently-touched one
 * (`candidateFiles`), each bounded by the entry and wall-clock budgets
 * `types.ts` holds. The adapter (`claude.ts`) reads only through them.
 */
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type CandidateScan,
  forEachDirEntry,
  isConfirmedAbsence,
  MAX_CANDIDATE_FILES_SCANNED,
  MAX_TRANSCRIPT_READ_BYTES,
  maxCandidateScanMs,
  scanBudgetExceeded,
  type TranscriptSnapshot,
} from "./types.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { currentMs } from "../../../../../../../plugin/shared/time.ts";

/** What reading one session's transcripts by name found. */
export interface SessionLookup {
  /** Its transcripts changed since the pass started. */
  files: string[];
  /** The subset of `files` the lookup found by name. */
  own: ReadonlySet<string>;
  /**
   * Whether the session's own transcript was found and every listing and
   * file stat in the lookup completed within its bounds, and no file is
   * larger than the tail the detection reads: then the walk's truncation
   * hides nothing of this pass. The detection loop still clears it when a
   * file it reads from `own` fails to read.
   */
  read: boolean;
}

/**
 * The wall-clock bound of the by-name lookup, in milliseconds: its own
 * dial (`DRIVE_PR_QUOTA_MAX_LOOKUP_MS`), apart from the walk's, since the
 * lookup is the cheaper read that must still finish when the walk does not.
 */
function maxLookupMs(): number {
  const raw = Number(process.env.DRIVE_PR_QUOTA_MAX_LOOKUP_MS);
  return Number.isFinite(raw) &&
    raw >= 0 &&
    process.env.DRIVE_PR_QUOTA_MAX_LOOKUP_MS !== ""
    ? raw
    : 5000;
}

/**
 * The transcripts of session `sessionId` changed since `sinceMs`, read
 * without walking the tree: `<project>/<sessionId>.jsonl` and the subagent
 * transcripts under `<project>/<sessionId>/subagents/`, for every project
 * directory. Only the top level is listed and the entry and time budgets
 * of the walk bound it. The file name only narrows where to look: every
 * record read is still matched on its own `sessionId`. A file that vanished
 * is absent; any other failure to read one, a bound reached or a file
 * larger than the detection's tail leaves the lookup incomplete.
 */
function sessionFiles(sessionId: string, sinceMs: number): SessionLookup {
  // A session id names a file; one that could name a path is not read.
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId))
    return { files: [], own: new Set(), read: false };
  const root = projectsRoot();
  const files: string[] = [];
  let found = false;
  let complete = true;
  let scanned = 0;
  const deadlineAt = currentMs() + maxLookupMs();
  const exceeded = (): boolean => {
    if (
      scanBudgetExceeded(
        scanned,
        MAX_CANDIDATE_FILES_SCANNED,
        deadlineAt,
        currentMs(),
      )
    ) {
      complete = false;
      return true;
    }
    scanned++;
    return false;
  };
  // Whether `path` exists, with any failure but a confirmed absence
  // leaving the lookup incomplete.
  const present = (path: string): boolean => {
    try {
      statSync(path);
      return true;
    } catch (err) {
      if (!isConfirmedAbsence(err)) complete = false;
      return false;
    }
  };
  const keep = (path: string): void => {
    try {
      const st = statSync(path);
      if (st.mtimeMs >= sinceMs) {
        files.push(path);
        if (st.size > MAX_TRANSCRIPT_READ_BYTES) complete = false;
      }
    } catch (err) {
      if (!isConfirmedAbsence(err)) complete = false;
    }
  };
  const listed = forEachDirEntry(root, (project) => {
    if (exceeded()) return false;
    if (!project.isDirectory()) return true;
    const dir = join(root, project.name);
    const transcript = join(dir, `${sessionId}.jsonl`);
    if (present(transcript)) {
      found = true;
      keep(transcript);
    }
    const subagents = join(dir, sessionId, "subagents");
    if (!present(subagents)) return true;
    const all = forEachDirEntry(subagents, (entry) => {
      if (exceeded()) return false;
      if (!entry.isDirectory() && entry.name.endsWith(".jsonl"))
        keep(join(subagents, entry.name));
      return true;
    });
    if (!all) complete = false;
    return true;
  });
  return { files, own: new Set(files), read: found && listed && complete };
}

/**
 * Where Claude Code keeps transcripts. Overridable so the tests can point at a
 * fixture tree without writing to a developer's real one.
 */
function projectsRoot(): string {
  const override = process.env.DRIVE_PR_CLAUDE_PROJECTS_DIR;
  if (override !== undefined && override !== "") return override;
  // `CLAUDE_CONFIG_DIR` relocates Claude Code's own state directory — an
  // execution service may provision it per slot outside the worktree (for
  // example `CLAUDE_CONFIG_DIR=/srv/agents/<slot>/claude`). See the Codex
  // adapter's identical `CODEX_HOME` handling.
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  return configDir !== undefined && configDir !== ""
    ? join(configDir, "projects")
    : join(homedir(), ".claude", "projects");
}

/**
 * Files are found by MTIME and confirmed by CONTENT, never by the directory
 * name. Claude Code derives a project directory from the cwd by a punctuation
 * substitution it has changed before and does not document; a driver that
 * computed that slug would silently stop finding evidence the day it changes,
 * and silently-stops-detecting is the failure mode this module is here to
 * remove. The mtime filter keeps the scan small; the `cwd` field inside the
 * record is what actually binds evidence to this worktree.
 */
export function candidateFiles(
  sinceMs: number,
  transcripts?: Map<string, TranscriptSnapshot>,
): CandidateScan {
  const root = projectsRoot();
  const out: string[] = [];
  let scanned = 0;
  let truncated = false;
  let budgetExhausted = false;
  const deadlineAt = currentMs() + maxCandidateScanMs();
  // root/project/session/subagents/file is the deepest supported layout.
  // Every directory entry shares the aggregate count and time budgets.
  const MAX_DIRECTORY_DEPTH = 3;
  const walk = (dir: string, depth: number): void => {
    const complete = forEachDirEntry(dir, (entry) => {
      if (
        scanBudgetExceeded(
          scanned,
          MAX_CANDIDATE_FILES_SCANNED,
          deadlineAt,
          currentMs(),
        )
      ) {
        truncated = true;
        budgetExhausted = true;
        return false;
      }
      scanned++;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DIRECTORY_DEPTH) walk(path, depth + 1);
      } else if (depth > 0 && entry.name.endsWith(".jsonl")) {
        try {
          const { mtimeMs, size, dev, ino } = statSync(path);
          if (mtimeMs >= sinceMs) {
            out.push(path);
            transcripts?.set(path, { size, dev, ino });
          }
        } catch (err) {
          // A vanished file is absent; any other failure makes the snapshot
          // incomplete, so detection must not mistake the missed file for new.
          if (!isConfirmedAbsence(err)) truncated = true;
        }
      }
      return !budgetExhausted;
    });
    if (!complete) truncated = true;
  };
  walk(root, 0);
  return { files: out, truncated };
}

/**
 * Sample again the append positions of session `sessionId`'s own transcripts
 * among `transcripts`: `<sessionId>.jsonl` and the files under
 * `<sessionId>/subagents/`, the same names `sessionFiles` reads. It stats
 * only those files and lists no directory. An unreadable file loses its
 * append position so detection falls back to the exact spawn time.
 */
export function resampleSessionTranscripts(
  transcripts: ReadonlyMap<string, TranscriptSnapshot>,
  sessionId: string,
): ReadonlyMap<string, TranscriptSnapshot> {
  let sampled: Map<string, TranscriptSnapshot> | undefined;
  for (const path of transcripts.keys()) {
    const dir = dirname(path);
    const own =
      basename(path) === `${sessionId}.jsonl` ||
      (basename(dir) === "subagents" && basename(dirname(dir)) === sessionId);
    if (!own) continue;
    sampled ??= new Map(transcripts);
    try {
      const { size, dev, ino } = statSync(path);
      sampled.set(path, { size, dev, ino });
    } catch (error) {
      sampled.delete(path);
      swallow(
        error,
        "a resumed transcript's append position was not resampled",
      );
    }
  }
  return sampled ?? transcripts;
}

/**
 * `walked`, with the transcripts of `sessionId` read by name when there is
 * one (`sessionFiles`), and whether that lookup read the session whole.
 */
export function withSessionFiles(
  walked: readonly string[],
  sessionId: string | null,
  sinceMs: number,
): SessionLookup {
  if (sessionId === null)
    return { files: [...walked], own: new Set(), read: false };
  const own = sessionFiles(sessionId, sinceMs);
  return {
    files: [...new Set([...own.files, ...walked])],
    own: own.own,
    read: own.read,
  };
}
