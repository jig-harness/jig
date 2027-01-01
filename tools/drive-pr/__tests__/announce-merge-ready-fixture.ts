/**
 * Shared fixture for the drive-pr announce-merge-ready test files: running
 * `announce-merge-ready.ts` against a fixture forge and the converged fixture
 * head the programming tests announce on.
 */
import { beforeAll } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import {
  SCRIPTS,
  writeVerifiedSha,
  HEAD,
  type Fixture,
  binDir,
  scratchClean,
  announcePolicyEnv,
  gitCleanEnv,
  writeFixture,
} from "./drive-pr-harness.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";

// The announcement's literal opening line, as the script composes it. The
// sweep matches on this SHAPE — opener first, head marker last — so the
// fixture has to reproduce it exactly; a rival that does not is not an
// announcement, which is the whole point of the guard.
export const OPENER = "**Safe to merge from the driver's perspective.**";

function seedAnnouncement(
  dir: string,
  stateDir: string,
  head: string,
  body?: string,
  seedState?: (stateDir: string) => void,
): void {
  writeVerifiedSha(stateDir, head);
  seedState?.(stateDir);
  if (body === undefined) return;
  const path = join(dir, "issue-comments.json");
  const comments = JSON.parse(readFileSync(path, "utf8"));
  comments.push({
    id: 8,
    body,
    user: { login: "drive-user" },
    author_association: "OWNER",
    created_at: "2026-01-01T00:00:00Z",
  });
  writeFileSync(path, JSON.stringify(comments));
}

function readPosts(dir: string, posted: boolean): string {
  return posted ? readFileSync(join(dir, "posted.jsonl"), "utf8") : "";
}

export async function announce(
  f: Fixture,
  paginateFails: boolean,
  opts: {
    raceAfterPost?: boolean;
    postedIdBase?: string;
    /** Add a lower-id comment that merely QUOTES the head marker. */
    quoter?: boolean;
    /** Add a lower-id, perfectly-shaped announcement from an untrusted author. */
    forger?: boolean;
    /** Add a trusted announcement that ends with no head marker. */
    malformed?: boolean;
    /** An earlier run's announcement, left standing for this (now stale) head. */
    staleAnnouncementFor?: string;
    /** Id of the rival's announcement in the race fixture. Default 1. */
    rivalId?: string;
    /** Extra environment — deadline knobs, stub stall mode. */
    env?: Record<string, string>;
    /** Working tree to run in. Defaults to the CLEAN scratch repo. */
    cwd?: string;
    /**
     * A scratch edit lands in `cwd` once the shared head-reads counter
     * exceeds this number — modelling the tree going from clean to dirty
     * partway through the run, after the up-front cleanliness pass has
     * already seen it clean.
     */
    dirtyAfterReads?: number;
    /**
     * A COMMIT lands in `cwd` once the shared head-reads counter exceeds
     * this number — advancing local HEAD past what drive-status.ts already
     * verified, while leaving `git status` clean.
     */
    commitAfterReads?: number;
    /** A scratch edit lands in `cwd` DURING the POST call itself. */
    dirtyOnPost?: boolean;
    /**
     * A scratch edit lands in `cwd` once the shared sweep-reads counter
     * exceeds this number — for pinning a specific comment sweep among the
     * several this script makes.
     */
    dirtyAfterSweeps?: number;
    /** Comment sweeps past this many fail (the claim read-back). */
    failSweepsAfter?: number;
    /** A scratch edit lands in `cwd` DURING a comment DELETE call. */
    dirtyOnDelete?: boolean;
    /**
     * The PR flips to draft once checkLiveState()'s OWN read counter
     * exceeds this number — its first call (liveRc) still sees the
     * fixture's own isDraft, so this models the owner converting the PR
     * to draft during the comment sweep or a later re-check.
     */
    draftAfterLiveStateReads?: number;
    /** checkLiveState()'s own isDraft read answers with the field omitted. */
    malformedIsDraftOnLiveStateReads?: boolean;
    /** Prepended ahead of `binDir` in PATH — for a probe's own `git` stub. */
    extraBinDir?: string;
    dryRun?: boolean;
    /** The pull request's timeline events, replacing the empty default. */
    timeline?: unknown[];
    /** The stale announcement's writer can only read the repository. */
    readOnlyAnnouncer?: boolean;
    /** A trusted ready announcement that is already standing for this head. */
    existingBody?: string;
    /** Changes the drive state after its verified head was seeded. */
    seedState?: (stateDir: string) => void;
  } = {},
) {
  const cwd = opts.cwd ?? scratchClean.dir;
  const { dir, stateDir } = writeFixture(f, cwd);
  // Every announcement is downstream of the PR-global final-verification
  // gate. Tests in this block exercise the announcement's own later
  // fail-closed branches, so seed the exact-head pointer they require; the
  // dedicated negative probe below omits it deliberately.
  seedAnnouncement(
    dir,
    stateDir,
    f.head ?? HEAD,
    opts.existingBody,
    opts.seedState,
  );
  if (paginateFails) writeFileSync(join(dir, "paginate-fails"), "");
  if (opts.timeline !== undefined)
    writeFileSync(join(dir, "timeline.json"), JSON.stringify(opts.timeline));
  // Each option the fixture reads becomes a file of the same purpose: a
  // flag is an empty file, a counter or a head holds its value.
  const flagFiles: Array<[boolean | undefined, string]> = [
    [opts.raceAfterPost, "race-after-post"],
    [opts.dirtyOnDelete, "dirty-on-delete"],
    [
      opts.malformedIsDraftOnLiveStateReads,
      "malformed-isdraft-on-live-state-reads",
    ],
    [opts.dirtyOnPost, "dirty-on-post"],
  ];
  const valueFiles: Array<[string | number | undefined, string]> = [
    [opts.staleAnnouncementFor, "stale-announcement"],
    [opts.dirtyAfterSweeps, "dirty-after-sweeps"],
    [opts.failSweepsAfter, "fail-sweeps-after"],
    [opts.dirtyAfterReads, "dirty-after-reads"],
    [opts.commitAfterReads, "commit-after-reads"],
    [opts.draftAfterLiveStateReads, "draft-after-live-state-reads"],
  ];
  for (const [on, name] of flagFiles) {
    if (on) writeFileSync(join(dir, name), "");
  }
  for (const [value, name] of valueFiles) {
    if (value !== undefined && value !== "") {
      writeFileSync(join(dir, name), String(value));
    }
  }
  if (opts.readOnlyAnnouncer)
    writeFileSync(join(dir, "read-only-announcer"), "");
  const entryScript = join(SCRIPTS, "announce-merge-ready.ts");
  const proc = Bun.spawn(
    scriptArgv(entryScript, "999", ...(opts.dryRun ? ["--dry-run"] : [])),
    {
      // A scratch repo, never the real checkout: the script refuses to
      // announce over a dirty tree, and the real checkout is dirty whenever
      // anyone is editing it. gitCleanEnv, not process.env: a git hook
      // exports GIT_DIR and GIT_INDEX_FILE, and inheriting them points every
      // git call inside the script back at the real repository.
      cwd,
      env: {
        ...gitCleanEnv(),
        PATH: `${opts.extraBinDir ? `${opts.extraBinDir}${delimiter}` : ""}${binDir}${delimiter}${process.env.PATH}`,
        DRIVE_PR_FIXTURES: dir,
        DRIVE_PR_STATE_DIR: stateDir,
        DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
        DRIVE_PR_MERGE_MARKER_FIXTURE: `<!-- drive-pr-merge-ready: ${f.head} -->`,
        DRIVE_PR_ANNOUNCE_OPENER_FIXTURE: OPENER,
        ...(opts.rivalId ? { DRIVE_PR_RIVAL_ID: opts.rivalId } : {}),
        ...(opts.quoter ? { DRIVE_PR_QUOTER: "1" } : {}),
        ...(opts.forger ? { DRIVE_PR_FORGER: "1" } : {}),
        ...(opts.malformed ? { DRIVE_PR_MALFORMED: "1" } : {}),
        ...(opts.postedIdBase
          ? { DRIVE_PR_POSTED_ID_BASE: opts.postedIdBase }
          : {}),
        ...announcePolicyEnv(cwd, opts.env),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const posted = existsSync(join(dir, "posted.jsonl"));
  const deleted = existsSync(join(dir, "deleted.jsonl"))
    ? readFileSync(join(dir, "deleted.jsonl"), "utf8").trim().split("\n")
    : [];
  const write = readPosts(dir, posted);
  return { stdout, stderr, exitCode, posted, deleted, write };
}

// announce-merge-ready.ts calls drive-status.ts with no --no-head-sync (it is
// announcing about the REAL branch), so the fixture head must be the local
// HEAD of the tree it runs in or every probe here stops at HEAD_LAG —
// passing the fail-closed assertion for entirely the wrong reason. That
// tree is the clean scratch repo every spawn above defaults to, so its HEAD
// is the fixture head.
export let CONVERGED: Fixture & { head: string };
export function useAnnounceFixture(): void {
  beforeAll(() => {
    CONVERGED = {
      threads: [],
      reviewedSha: scratchClean.head,
      head: scratchClean.head,
    };
  });
}
