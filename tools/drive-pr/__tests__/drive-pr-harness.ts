import { sharedGhBinDir } from "./drive-pr-gh-stub.ts";
import { seedAcceptedLadder } from "./ladder-verdict-fixture.ts";
import { parkArgs, parkRecord } from "./park-record-fixture.ts";
import {
  copyScratchClean,
  copyScratchOther,
} from "../../../plugin/shared/__tests__/scratch-repo-templates.ts";
import {
  scopedStateDir,
  linkedScratchTree,
  fixtureStateTree,
} from "./scoped-state-dir.ts";
import assert from "node:assert/strict";
/**
 * Shared harness for the drive-pr-*.test.ts files: the stubbed `gh`, the
 * fixture writers, the scratch repositories and the probes. It was one
 * test file; it is split by describe block so each file stays within the
 * formatter's size limit. The suite-level notes on probe cost and the
 * spawn-boundary rule are in drive-pr-parsing.test.ts's header.
 */

import { afterAll, beforeAll, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { resolveActor } from "../../../packages/harness/src/skills/drive-pr/lib/state/actor.ts";
import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { worktreeLockName } from "../../../packages/harness/src/skills/drive-pr/lib/state/store.ts";
import { readState, writeState } from "./state-rows.ts";
import { checkRunOutput, type Fixture } from "./drive-pr-fixture-shape.ts";
export type { Fixture } from "./drive-pr-fixture-shape.ts";
// Imported, never restated: every fixture age below is derived from the
// production floor, so raising it cannot silently leave a probe sitting
// underneath it and passing vacuously.
import { STALLED_MIN_AGE_SEC } from "../../../packages/harness/src/skills/drive-pr/lib/status/evaluate.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { expectSpawnExited } from "../../../lib/test-helpers/expect-spawn-exit.ts";

export const SCRIPTS = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr",
);
export const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

/** Seed historical global verification without bypassing the production gate. */
export function writeVerifiedSha(stateDir: string, sha: string): void {
  const state = readState(stateDir, "999") ?? freshState(999);
  writeState(stateDir, "999", { ...state, verifiedSha: sha });
}
/**
 * The worktree lock's file name, resolved through the SAME function drive.ts
 * calls. Recomputing the hash here instead would let the two derivations drift
 * and still agree with each other's fixtures.
 */
export const WORKTREE_LOCK = await worktreeLockName();
/**
 * Opaque head tokens: 40 hex characters, and deliberately NOT objects this
 * repository contains. Almost every probe treats them as identity strings the
 * stubbed forge echoes back, so their only requirement is being distinct —
 * but a handful of paths (`reviewerPosition`, the abbreviation witness in
 * `drive-status.ts`) hand a fixture SHA to `git rev-parse`, and there a token
 * that happens to resolve silently changes what is under test.
 *
 * `HEAD` used to be a literal real commit (`c93a19d8`), reachable only from an
 * unrelated, long-idle `feature/…` branch on origin. Every probe that needed
 * it to resolve therefore passed only in a checkout that had fetched that
 * branch — CI's `fetch-depth: 0` does, a shallow or single-branch clone does
 * not — so the suite's verdict depended on a branch nobody would think twice
 * about deleting. `mode 5b` below already names this exact hazard for its own
 * fixture; the module constants must not have it either.
 * `realHead()` is what a probe
 * that genuinely needs git to answer uses instead, and
 * `the head tokens are not objects in this repository` pins the property.
 */
import { HEAD, stickyBody } from "./drive-pr-sticky-fixture.ts";
export { HEAD, stickyBody } from "./drive-pr-sticky-fixture.ts";
export const PREV = "7bd2ca906c111111111111111111111111111111";
// Keep the fake git push contract independent of guarded-push.ts's own
// forwarding allowlist. Both the fully stubbed and recording git shims use it.
export const GIT_PUSH_FLAG_GUARD = `(
  [[ "$1" == push ]] || exit 2
  shift
  # guarded-push.ts always calls \`git(['push', ...extra, remote, refspec])\`
  # — the remote comes immediately before the refspec, never after it. The
  # remote is the one the repository.remote setting names: the environment
  # layer's JIG__REPOSITORY__REMOTE when a probe sets it, else origin. Track
  # POSITION, not mere presence: checking "did 'origin' and a refspec token
  # occur somewhere" would still pass an accidentally swapped invocation
  # (\`git push <refspec> origin\`), which git itself rejects (the refspec is
  # not a valid remote name), but which recording only presence cannot catch.
  stage=remote
  for argument in "$@"; do
    case "$argument" in
      --force-with-lease|--force-with-lease=*|--atomic|--quiet|-q|--verbose|-v|--dry-run|--porcelain|--verify) continue ;;
    esac
    # Recognize (and reject) anything flag-shaped BEFORE the stage machine
    # below sees it — otherwise a misspelled flag like --forse-with-lease
    # would be judged as the remote/refspec positional instead of reported
    # as the unknown flag it actually is.
    case "$argument" in
      -*) echo "git push: unknown argument: $argument" >&2; exit 2 ;;
    esac
    case "$stage" in
      remote)
        [[ "$argument" == "\${JIG__REPOSITORY__REMOTE:-origin}" ]] || {
          echo "git push: expected remote '\${JIG__REPOSITORY__REMOTE:-origin}' first, got '$argument'" >&2; exit 2;
        }
        stage=refspec ;;
      refspec)
        case "$argument" in
          ?*:refs/heads/?*) stage=done ;;
          *) echo "git push: expected a refs/heads/* refspec after the remote, got '$argument'" >&2; exit 2 ;;
        esac ;;
      done) echo "git push: unexpected extra argument: $argument" >&2; exit 2 ;;
    esac
  done
  [[ "$stage" == done ]] || {
    echo 'git push: missing remote or refspec' >&2; exit 2;
  }
) || exit $?
`;
/**
 * This working tree's actor id, resolved through the SAME function the scripts
 * call, for the same reason `WORKTREE_LOCK` is: a literal copied from one
 * machine's output is a fixture that only holds on that machine, and a
 * re-implementation of the hash here is a second derivation to drift.
 *
 * Every `state()` call below runs with the suite's own cwd, so this is the
 * actor stamped onto every hold they make. The tests that need a SECOND actor
 * make a second real worktree (see the per-hold-provenance block) — the
 * derivation is not overridable, deliberately.
 */
export const ACTOR = await resolveActor();
/**
 * Real, correctly-ordered ISO instants for the `isRecycledPid` ordering
 * probes — NOT arbitrary string labels. A label
 * like `'dead-predecessor-token'` sorting before `'new-successor-token'` only
 * by lexicographic accident ('d' < 'n') pins the WRONG invariant: the
 * fixture would stay green even if the ordering comparison were removed
 * entirely, since it never actually exercises chronological order. These
 * round-trip through `new Date(ms).toISOString`, matching exactly what
 * `parseStrictIsoInstantMs` in `lease.ts` requires to trust them.
 */
export const OLDER_SESSION_TOKEN = new Date(Date.now() - 120_000).toISOString();
export const NEWER_SESSION_TOKEN = new Date(Date.now() - 60_000).toISOString();
/**
 * A `lastSeen` safely past `leaseStaleFloorMs()` (`LOCK_ACQUIRE_MAX_SEC * 1000
 * + RENEW_AFTER_MAX_MS` = 5.5 real minutes, `lease.ts`) — NOT past
 * `DRIVE_PR_LEASE_STALE_MIN`, which `leaseStaleMs()` floors at that same 5.5
 * minutes regardless of what the env var requests, so a naively "1-minute"
 * fixture would silently not be stale at all. 6 minutes clears the floor
 * without depending on any env override.
 */
export const STALE_LASTSEEN = new Date(Date.now() - 6 * 60_000).toISOString();
/** The SHA a held item's own `set-verified` stamps in the claim tests. */
export const HELD_PUSH = "11ea9f4c5b444444444444444444444444444444";
export const BASE = "de7e10ba5e222222222222222222222222222222";
export const BASE_MOVED = "de7e10ba5e333333333333333333333333333333";

/**
 * A commit that REALLY exists in whatever checkout the suite is running in,
 * resolved live rather than hardcoded. `HEAD` (the working tree's own tip) is
 * the one revision every checkout resolves — a depth-1 clone included — so a
 * probe keyed on it demands nothing of the environment.
 */
export async function realHead(): Promise<string> {
  return (await Bun.$`git rev-parse HEAD`.text()).trim();
}

// ── Fixtures ────────────────────────────────────────────────────────────────

// ── Scripted probes: drive-status.ts against a stubbed forge ────────────────

export const STICKY_ROUND = 7;

export type CheckRunFixture = NonNullable<Fixture["checkRuns"]>[number];

export const REVIEWER_RUN: CheckRunFixture = {
  name: "AI review (shadow)",
  status: "completed",
  conclusion: "neutral",
  app: "example-review",
};
/** The permanently-dormant CI arm. Matches every reviewer-NAME pattern. */
export const DORMANT_ARM: CheckRunFixture = {
  name: "AI review",
  status: "completed",
  conclusion: "skipped",
  app: "github-actions",
};
const REQUIRED_CI_RUNS: CheckRunFixture[] = [
  "code-quality-and-build",
  "tests",
  "Schema gate",
].map((name) => ({
  name,
  status: "completed",
  conclusion: "success",
  app: "github-actions",
  started: "2026-09-10T10:01:00Z",
}));

export let tmpRoot: string;
export let binDir: string;
/**
 * A per-suite scratch `$HOME`, so a probe that resolves `resolveStateDir`'s
 * default writes under `<suiteHome>/.local/state/jig/`, never the real
 * `~/.local/state/jig`. `gitCleanEnv` sets this for every subprocess the suite
 * spawns. A SUBPROCESS env, never an in-process `process.env.HOME =`: under
 * Bun, `os.homedir` ignores a runtime `$HOME` change.
 */
export let suiteHome: string;
/**
 * Env vars `beforeAll` overrides for the whole suite, and their values from
 * BEFORE it ran (`undefined` = the caller had them unset).
 *
 * bun runs every test FILE of one invocation in a single process, so these are
 * process-global: whatever `afterAll` leaves behind is what sibling files
 * observe. Deleting them unconditionally is not a restore — a caller that ran
 * `DRIVE_PR_LOCK_RETRY_MS=500 bun test` would have siblings see it UNSET, so
 * their timing depends on whether this file ran first.
 *
 * Every override is captured, not just the reported one: the others were
 * never restored at all, which leaks a VALUE into siblings rather than an
 * unset — the same defect, one degree worse.
 */
const SUITE_ENV_OVERRIDES = [
  "GH_CALL_TIMEOUT",
  "DRIVE_PR_HELPER_TIMEOUT",
  "DRIVE_PR_LOCK_RETRY_MS",
  "DRIVE_PR_ATTACH",
  "DRIVE_PR_CLAUDE_PROJECTS_DIR",
  "DRIVE_PR_CODEX_SESSIONS_DIR",
  "JIG_OVERLAY",
] as const;
let priorSuiteEnv: Map<string, string | undefined>;
/**
 * The suite's own child-process overrides while it runs, empty outside it. Set on
 * `process.env` like every override above, and also carried through
 * `gitCleanEnv()`, whose `DRIVE_PR_*` scrub would otherwise drop them from
 * every spawn built on it.
 */
let suiteChildEnv: Record<string, string> = {};
/** Scratch repos for the probes that read local HEAD and the working tree, materialized lazily per suite. */
let scratchCleanValue: { dir: string; head: string } | null = null;
let scratchOtherValue: { dir: string; head: string } | null = null;
let scratchSiblingValue: { dir: string; head: string } | null = null;

function ensureScratchClean(): { dir: string; head: string } {
  if (scratchCleanValue === null) {
    scratchCleanValue = makeScratchRepo("scratch-clean");
  }
  return scratchCleanValue;
}
function ensureScratchOther(): { dir: string; head: string } {
  if (scratchOtherValue === null) {
    scratchOtherValue = makeScratchRepo("scratch-other");
  }
  return scratchOtherValue;
}
function ensureScratchSibling(): { dir: string; head: string } {
  if (scratchSiblingValue === null) {
    scratchSiblingValue = linkedScratchTree(
      ensureScratchClean().dir,
      join(tmpRoot, "scratch-sibling"),
    );
  }
  return scratchSiblingValue;
}

export const scratchClean: { readonly dir: string; readonly head: string } = {
  get dir() {
    return ensureScratchClean().dir;
  },
  get head() {
    return ensureScratchClean().head;
  },
};
export const scratchSibling: { readonly dir: string; readonly head: string } = {
  get dir() {
    return ensureScratchSibling().dir;
  },
  get head() {
    return ensureScratchSibling().head;
  },
};
export const scratchOther: { readonly dir: string; readonly head: string } = {
  get dir() {
    return ensureScratchOther().dir;
  },
  get head() {
    return ensureScratchOther().head;
  },
};

/**
 * `process.env` minus every `GIT_*` pointer.
 *
 * Git hooks export `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE` into their
 * children, so a suite invoked from a hook inherits them — and `git init` in a
 * temp directory then operates on the REAL repository, committing into it and
 * rewriting its index. Scrub before touching any scratch repo.
 */
/**
 * The environment of an announcement run for PR #999 in the scratch repo at
 * `cwd`, whose base-branch policy (`$DRIVE_PR_POLICY_BASE`) names the
 * draft-skipping reviewers `env`'s `JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS`
 * lists (none when absent). The commit is dangling, so HEAD does not move.
 */
export function announcePolicyEnv(
  cwd: string,
  env: Record<string, string> = {},
): Record<string, string> {
  const { JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS: skippers, ...rest } = env;
  const clean = gitCleanEnv();
  const git = (input: string, ...args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd,
      env: clean,
      stdin: Buffer.from(input),
    })
      .stdout.toString()
      .trim();
  const yaml = `review:\n  draft_skipping_reviewers: ${skippers ?? "[]"}\n`;
  const blob = git(yaml, "hash-object", "-w", "--stdin");
  const sub = git(`100644 blob ${blob}\tjig.yaml\n`, "mktree");
  const root = git(`040000 tree ${sub}\t.config\n`, "mktree");
  const commit = git("", "commit-tree", root, "-m", "base policy");
  return { ...rest, DRIVE_PR_TARGET: "999", DRIVE_PR_POLICY_BASE: commit };
}

export function gitCleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    // `DRIVE_PR_*` is scrubbed for the same reason `GIT_*` is: this suite runs
    // INSIDE a drive as often as not (drive.ts spawns a pass, the pass runs
    // the gates), and `drive.ts` exports `DRIVE_PR_TARGET` / `DRIVE_PR_SESSION`
    // / `DRIVE_PR_STATE_DIR` into everything beneath it. Inheriting those makes
    // a scratch-repo probe's `finish-round.ts` spawn (via `guarded-push.ts`)
    // read the REAL drive target and refuse a push to its own throwaway PR
    // #999 — measured: every `finish-round.ts` test in this file
    // fails when the suite is run from inside a live drive-pr pass, passing
    // only when launched from a plain shell. Same fix as
    // `tools/packages/harness/resolve-review-comments/scripts.test.ts`'s `gitCleanEnv()`.
    // Every test that wants one of these sets it EXPLICITLY in its
    // own `env` afterward, which still wins.
    //
    // `CLAUDE_PID` is the identical hazard through a harness-level variable
    // rather than a drive-pr one: it is NOT `DRIVE_PR_`-prefixed, so it
    // survived every fix above, and `lib/state/lease.ts#resolveSession`'s own
    // tier-2 fallback reads it — a suite run from inside a live Claude Code
    // session (this file's own doc comment above already says that is common,
    // not exotic) inherits the REAL session's pid through it, so a `999`-PR
    // probe can read back a lease as "already held by session pid <the real
    // one>" (measured on the `drive.ts loop control` `set-ci-hold` fixtures
    // specifically, the same shape as the `DRIVE_PR_SESSION` measurement
    // above).
    //
    // `JIG_PROVIDER_IDENTITY` is the fourth, same shape: a driver spawned on
    // a provider account exports it into its pass, and a suite run from
    // inside that pass inherits the REAL account's identity — so every
    // subscription-account scenario in the quota tests reads as a provider
    // one and fails (measured on `drive-pr-pass-sign-in.test.ts`'s
    // conflict-park fixture, which parked as the provider account's refused
    // credential instead of the subscription sign-in it stages). Every test
    // that wants one sets it EXPLICITLY in its own `env`, which still wins.
    if (
      k.startsWith("GIT_") ||
      k.startsWith("DRIVE_PR_") ||
      k === "CLAUDE_PID" ||
      k === "JIG_PROVIDER_IDENTITY" ||
      v === undefined
    ) {
      continue;
    }
    env[k] = v;
  }
  // Restore only overrides owned by `useDrivePrSuite()`, including its empty
  // transcript roots; inherited drive state stays scrubbed.
  Object.assign(env, suiteChildEnv);
  // Set AFTER the copy, unconditionally, so it wins over whatever the real
  // process.env carries — see `suiteHome`'s own doc comment for why.
  env.HOME = suiteHome;
  // Windows' home directory is USERPROFILE, not HOME.
  env.USERPROFILE = suiteHome;
  return env;
}

/**
 * Writes a real, resolvable, parentless commit into THIS repository's object
 * store — touching no ref, index, or worktree — so a probe can hand
 * `drive-status.ts` a SHA it can actually `git rev-parse` in the same repo the
 * script runs its own git calls against. A hardcoded literal SHA is only ever
 * resolvable on the machine that happened to have the object lying around
 * (e.g. via local-only Conductor refs); this is created fresh, on THIS
 * checkout, every run — CI included.
 *
 * The identity is supplied explicitly: `commit-tree` needs an author and will
 * not invent one, so on a machine with no `user.email` — every CI runner — it
 * exits 128 with "Author identity unknown" without it.
 */
export function makeOrphanCommit(message: string): string {
  const gitOut = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], {
      env: {
        ...gitCleanEnv(),
        GIT_AUTHOR_NAME: "drive-pr probe",
        GIT_AUTHOR_EMAIL: "probe@example.invalid",
        GIT_COMMITTER_NAME: "drive-pr probe",
        GIT_COMMITTER_EMAIL: "probe@example.invalid",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    // Surface git's own message; a bare empty string here would fail the
    // assertions below for a reason nobody could read off the output.
    expect(`git ${args[0]}: ${r.stderr.toString().trim()}`).toBe(
      `git ${args[0]}: `,
    );
    return r.stdout.toString().trim();
  };
  const tree = gitOut("rev-parse", "HEAD^{tree}");
  return gitOut("commit-tree", tree, "-m", message);
}

/**
 * A two-commit repo, hooks disabled, whose HEAD a probe can name. Two commits
 * rather than one because the retraction probes resolve HEAD~1, which a
 * single-commit repo has no answer for.
 */
export function makeScratchRepo(name: string): {
  dir: string;
  head: string;
} {
  const dir = join(tmpRoot, name);
  const env = gitCleanEnv();
  return name === "scratch-other"
    ? copyScratchOther(dir, env)
    : copyScratchClean(dir, env);
}

/**
 * A repo with a merge conflict resolved back to a tree that matches what was
 * already committed — `git checkout --ours` + `git add`, never `git commit` —
 * so `MERGE_HEAD` sits in the git-dir while `git status --porcelain` (even
 * hardened with `--untracked-files=normal --ignore-submodules=none`) reports
 * empty. Reproduces that gap.
 */
export function makeUnresolvedMergeRepo(name: string): {
  dir: string;
  head: string;
} {
  const dir = join(tmpRoot, name);
  mkdirSync(dir, { recursive: true });
  const env = gitCleanEnv();
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "probe@example.invalid");
  git("config", "user.name", "drive-pr probe");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  git("config", "core.hooksPath", "/dev/null");
  writeFileSync(join(dir, "f.txt"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "base", "--no-verify");
  git("checkout", "-q", "-b", "other");
  writeFileSync(join(dir, "f.txt"), "other\n");
  git("commit", "-qam", "other", "--no-verify");
  git("checkout", "-q", "main");
  writeFileSync(join(dir, "f.txt"), "mainline\n");
  git("commit", "-qam", "mainline", "--no-verify");
  git("merge", "-q", "other", "--no-edit");
  // Resolve, but stop short of the commit that would clear MERGE_HEAD — the
  // whole point.
  git("checkout", "--ours", "f.txt");
  git("add", "f.txt");
  const head = git("rev-parse", "HEAD").stdout.toString().trim();
  return { dir, head };
}

/**
 * A repo whose two-commit cherry-pick stopped on a conflict at its first
 * commit, which was resolved and concluded with a bare `git commit`: that
 * removes `CHERRY_PICK_HEAD`, but `sequencer/todo` still lists the second
 * commit, and `git status --porcelain` reports empty.
 */
export function makeStalledSequencerRepo(name: string): {
  dir: string;
  head: string;
} {
  const dir = join(tmpRoot, name);
  mkdirSync(dir, { recursive: true });
  const env = gitCleanEnv();
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "probe@example.invalid");
  git("config", "user.name", "drive-pr probe");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  git("config", "core.hooksPath", "/dev/null");
  writeFileSync(join(dir, "f.txt"), "base\n");
  git("add", "-A");
  git("commit", "-qm", "base", "--no-verify");
  git("checkout", "-q", "-b", "other");
  writeFileSync(join(dir, "f.txt"), "other\n");
  git("commit", "-qam", "other", "--no-verify");
  writeFileSync(join(dir, "g.txt"), "still to apply\n");
  git("add", "-A");
  git("commit", "-qm", "other follow-up", "--no-verify");
  git("checkout", "-q", "main");
  writeFileSync(join(dir, "f.txt"), "mainline\n");
  git("commit", "-qam", "mainline", "--no-verify");
  git("cherry-pick", "main..other");
  writeFileSync(join(dir, "f.txt"), "resolved\n");
  git("add", "f.txt");
  git("commit", "-q", "--no-edit", "--no-verify");
  const head = git("rev-parse", "HEAD").stdout.toString().trim();
  return { dir, head };
}

/**
 * A repo with an interactive rebase paused at an `edit` instruction — clean
 * index/worktree (the paused commit is fully checked out), `rebase-merge`
 * sitting in the git-dir because the rebase itself was never continued or
 * aborted. Reproduces the gap where `unconcludedGitOpMarker()` checked only
 * MERGE_HEAD/CHERRY_PICK_HEAD/REVERT_HEAD, missing rebase/am state.
 *
 * The sequence editor is a script FILE, not an inline `sed -i` invocation:
 * BSD sed (macOS, local runs) and GNU sed (CI's Linux runners) take the
 * in-place-edit flag differently, but piping through a temp file and `mv`
 * needs no `-i` at all, so the same script works on both.
 */
export function makeRebasePausedRepo(name: string): {
  dir: string;
  head: string;
} {
  const dir = join(tmpRoot, name);
  mkdirSync(dir, { recursive: true });
  const env = gitCleanEnv();
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "probe@example.invalid");
  git("config", "user.name", "drive-pr probe");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  git("config", "core.hooksPath", "/dev/null");
  writeFileSync(join(dir, "f.txt"), "commit1\n");
  git("add", "-A");
  git("commit", "-qm", "commit1", "--no-verify");
  writeFileSync(join(dir, "f.txt"), "commit2\n");
  git("add", "-A");
  git("commit", "-qm", "commit2", "--no-verify");
  writeFileSync(join(dir, "f.txt"), "commit3\n");
  git("add", "-A");
  git("commit", "-qm", "commit3", "--no-verify");
  // OUTSIDE `dir`, or it lands as an untracked file inside the very repo
  // this helper is trying to leave clean.
  const seqEditorPath = join(tmpRoot, `${name}-seq-editor.sh`);
  // Git runs the editor by its exact name, through its own shell, which on
  // Windows wants forward slashes.
  writeFileSync(
    seqEditorPath,
    [
      "#!/usr/bin/env bash",
      'sed -e "1s/^pick/edit/" "$1" > "$1.tmp" && mv "$1.tmp" "$1"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  Bun.spawnSync(["git", "rebase", "-i", "HEAD~2"], {
    cwd: dir,
    env: {
      ...env,
      GIT_SEQUENCE_EDITOR: seqEditorPath.replaceAll("\\", "/"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const head = git("rev-parse", "HEAD").stdout.toString().trim();
  return { dir, head };
}

/**
 * A repo whose round commit RENAMES its only file (`git mv`). Exercises the
 * rename case: without `--no-renames` on `changedFilesSinceExcludingMerges`'s
 * `git log`, a rename reports only the destination path, so a thread still
 * anchored to the pre-rename path never lands in `touched` and the guard misses
 * it.
 */
export function makeRenameRepo(name: string): {
  dir: string;
  verifiedSha: string;
  head: string;
} {
  const dir = join(tmpRoot, name);
  mkdirSync(dir, { recursive: true });
  const env = gitCleanEnv();
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(`git ${args[0]}: ${r.stderr.toString().trim()}`).toBe(
      `git ${args[0]}: `,
    );
    return r;
  };
  const gitOut = (...args: string[]) =>
    git(...args)
      .stdout.toString()
      .trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "probe@example.invalid");
  git("config", "user.name", "drive-pr probe");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  git("config", "core.hooksPath", "/dev/null");

  writeFileSync(join(dir, "old-name.txt"), `${name}\n`);
  git("add", "-A");
  git("commit", "-qm", `seed ${name}`, "--no-verify");
  const verifiedSha = gitOut("rev-parse", "HEAD");

  // `changedFilesSinceExcludingMerges` unconditionally excludes
  // `^origin/develop` regardless of which base `roundBase()` resolved, so
  // this ref must exist even though this fixture has no base-sync merge of
  // its own — point it at the same commit the round started from.
  git("remote", "add", "origin", "git@github.com:example-org/example-repo.git");
  git("update-ref", "refs/remotes/origin/develop", verifiedSha);

  git("mv", "old-name.txt", "new-name.txt");
  git("commit", "-qm", `rename ${name}`, "--no-verify");
  const head = gitOut("rev-parse", "HEAD");

  return { dir, verifiedSha, head };
}

/**
 * Register the suite-wide setup and teardown. Every drive-pr-*.test.ts
 * file calls this once at its top level.
 */
export function useDrivePrSuite(): void {
  beforeAll(() => {
    // The scripts carry their OWN deadlines — `GH_CALL_TIMEOUT` (30s per `gh`
    // call) and `DRIVE_PR_HELPER_TIMEOUT` (120s per helper) — and the stub `gh`
    // here is a bash+jq process tree, so on a loaded machine those fire well
    // before bun's per-test budget does. A fired SCRIPT deadline presents as an
    // empty state, which reads like a parse bug rather than a timeout, and it
    // lands on a different test each run. Nothing in this file asserts a deadline
    // path, so bounding them generously removes a false failure without weakening
    // any probe.
    priorSuiteEnv = new Map(
      SUITE_ENV_OVERRIDES.map((k) => [k, process.env[k]] as const),
    );
    process.env.GH_CALL_TIMEOUT = "120";
    process.env.DRIVE_PR_HELPER_TIMEOUT = "300";
    // Compress the state lock's poll pacing for every subprocess this suite
    // spawns. The per-PR lock is a POLLING mutex, so its
    // retry interval is the handoff latency between contending claimants — at
    // the production default (1s) the concurrency probes spend almost all of
    // their wall-clock sleeping between polls, and under machine load that
    // quantum amplified into per-test-budget blowups. 25ms keeps every
    // probe's contention real while removing only the sleeping; a test that
    // needs the production pacing sets its own value in its spawn env.
    // No attach: fixture PRs have no head to fetch (attach-pr.test.ts).
    suiteChildEnv = {
      DRIVE_PR_LOCK_RETRY_MS: "25",
      DRIVE_PR_ATTACH: "off",
      // The scratch repos have no fetchable base branch: the drive reads this
      // trusted environment layer when the base policy cannot be read.
      JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS: "[]",
    };
    Object.assign(process.env, suiteChildEnv);
    // The consumer configuration every probe reads: the reviewer app the
    // fixtures post as, the base branch the scratch repositories carry, and
    // the plan command the round-plan probes stub.
    process.env.JIG_OVERLAY = join(import.meta.dir, "fixtures", "overlay.yaml");

    tmpRoot = mkdtempSync(join(tmpdir(), "drive-pr-test-"));
    binDir = sharedGhBinDir();
    // Point BOTH vendor state roots at empty fixture dirs for the whole suite.
    // `drive.ts` now snapshots them before EVERY round, not only
    // when diagnosing a failed pass, so without this every spawned drive in
    // this file synchronously walks the developer's real `~/.claude/projects`
    // and `~/.codex/sessions` — measured at 5932 files here — on every round.
    // That is both wall time across the repo's most timing-sensitive suite and
    // a dependency on machine state, which quota.test.ts's own header rejects
    // ("FIXTURES, NOT THE MACHINE'S REAL STATE").
    //
    // Preserve these suite-owned defaults in both process.env and gitCleanEnv().
    // Tests that need populated trees override the keys after the spread.
    for (const [key, name] of [
      ["DRIVE_PR_CLAUDE_PROJECTS_DIR", "empty-claude-projects"],
      ["DRIVE_PR_CODEX_SESSIONS_DIR", "empty-codex-sessions"],
    ] as const) {
      const emptyDir = join(tmpRoot, name);
      mkdirSync(emptyDir, { recursive: true });
      process.env[key] = emptyDir;
      suiteChildEnv[key] = emptyDir;
    }
    suiteHome = mkdtempSync(join(tmpdir(), "drive-pr-test-home-"));
    scratchCleanValue = null;
    scratchOtherValue = null;
    scratchSiblingValue = null;
  });

  afterAll(() => {
    // RESTORE the beforeAll overrides rather than deleting them: bun runs every
    // test FILE of one invocation in a single process, so what is left here is
    // what lock.test.ts and every other sibling observes. See
    // SUITE_ENV_OVERRIDES for why a delete is not a restore.
    //
    // Guarded because bun runs afterAll even when beforeAll THREW, in which
    // case the map was never built — an unguarded iteration would replace the
    // real beforeAll failure with a TypeError from teardown.
    suiteChildEnv = {};
    if (priorSuiteEnv) {
      for (const [key, value] of priorSuiteEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    // Same beforeAll-threw guard as above: `rmSync(undefined)` is a TypeError,
    // and setup dying before mkdtemp would have teardown mask the real error.
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
    if (suiteHome) rmSync(suiteHome, { recursive: true, force: true });
  });
}

let fixtureSeq = 0;

export type FixtureThread = NonNullable<Fixture["threads"]>[number];

/**
 * A thread's GraphQL comment nodes. Default — no `comments` given — is the
 * single `a finding` comment every older fixture assumed, at the
 * thread's own permalink; an explicit list gets a permalink PER comment,
 * because the reconciliation sweep keys a re-hold on the qualifying comment's
 * own url and one url shared across a thread could not tell "the same reply"
 * from "a different one" (same reason reconcile-replied-threads.test.ts builds
 * its fixtures that way).
 */
function threadCommentNodes(
  t: FixtureThread,
  originalCommitOid = HEAD,
): Array<Record<string, unknown>> {
  const cs: NonNullable<FixtureThread["comments"]> = t.comments ?? [
    { authorAssociation: t.authorAssociation ?? "NONE", body: "a finding" },
  ];
  return cs.map((c, i) => ({
    url:
      t.comments === undefined
        ? `https://example.invalid/${t.id}`
        : `https://example.invalid/${t.id}/comment-${i}${c.id === undefined ? "" : `#discussion_r${c.id}`}`,
    author: {
      login:
        c.author ??
        (c.authorAssociation === "OWNER" ||
        c.authorAssociation === "MEMBER" ||
        c.authorAssociation === "COLLABORATOR"
          ? "example-user-2"
          : "example-review[bot]"),
      __typename: (c.bot ?? t.bot) ? "Bot" : "User",
    },
    authorAssociation: c.authorAssociation ?? "NONE",
    createdAt: new Date(Date.UTC(2026, 8, 10, 10, 0, i)).toISOString(),
    lastEditedAt: null,
    body: c.body,
    originalCommit: { oid: originalCommitOid },
  }));
}

/**
 * Default `updated_at` for the fixture's sticky comment.
 *
 * Chosen against the two bypass conditions it interacts with, so that probes
 * NOT about the sticky's dating stay unaffected — it clears the age floor
 * (condition 4) and post-dates `OLD_ENOUGH_STARTED`, the start every bypass
 * fixture uses (condition 5). A probe that IS about the dating overrides
 * `stickyUpdatedAt` explicitly.
 *
 * Derived from `STALLED_MIN_AGE_SEC` rather than written as a wall-clock
 * figure: at a hardcoded 15 minutes, raising the production floor past that
 * would leave every bypass probe failing condition 4 — the CONVERGED and
 * ROUND_READY probes would redden honestly, but the four AWAITING_REVIEWER
 * probes would keep passing for the wrong reason, asserting nothing about the
 * condition each is named for (a fail-closed conjunction needs each clause to
 * be the sole decider in its own probe).
 */
const DEFAULT_STICKY_UPDATED_AT = new Date(
  Date.now() - STALLED_MIN_AGE_SEC * 2 * 1000,
).toISOString();

export function writeFixture(
  f: Fixture,
  cwd = process.cwd(),
): { dir: string; stateDir: string } {
  const dir = join(tmpRoot, `fx-${++fixtureSeq}`);
  const stateDir = scopedStateDir(join(dir, "state"), cwd);
  mkdirSync(dir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const head = f.head ?? HEAD;

  const w = (name: string, value: unknown) =>
    writeFileSync(join(dir, name), JSON.stringify(value));

  const baseHead = f.base ?? BASE;
  const prView = (
    oid: string,
    baseOid: string,
    mergeable?: string,
    state?: string | null,
    isDraftOverride?: boolean,
  ) => ({
    number: 999,
    state: state !== undefined ? state : (f.prState ?? "OPEN"),
    // `null` (not omitted) models GitHub answering the field WITH a null
    // value — the partial-response shape the draft gate must refuse rather
    // than read as "Ready for review". `isDraftAbsent` models the field
    // OMITTED entirely, a distinct wire shape from `null`: `undefined` here
    // relies on `JSON.stringify` dropping an `undefined`-valued key from its
    // output, which is what actually serialises the key away.
    isDraft:
      isDraftOverride !== undefined
        ? isDraftOverride
        : f.isDraftAbsent
          ? undefined
          : f.isDraft === null
            ? null
            : (f.isDraft ?? false),
    headRefOid: oid,
    headRefName: "feature/ENG-9999-probe",
    // `null`, not omitted: models GitHub answering the field but with no value,
    // which the drive.ts fallback message (not a guessed "develop") survives.
    baseRefName: f.baseRefNameMissing ? null : "develop",
    baseRefOid: f.baseRecorded ?? baseOid,
    baseRef: { target: { oid: baseOid } },
    mergeable: mergeable ?? f.mergeable ?? "MERGEABLE",
    // `null` models the same partial-response shape as `baseRefName` above:
    // answered, but with no value. Both are REPORTED fields, never branched
    // on, so neither is validated — see the mergeStateStatus test below.
    mergeStateStatus: f.mergeStateStatusMissing
      ? null
      : (f.mergeStateStatus ?? "CLEAN"),
    labels: f.ciHeld ? [{ name: "ci:hold" }] : [],
    headRepositoryOwner: { login: f.headRepoOwner ?? "example-org" },
    headRepository: { name: "example-repo" },
    nameWithOwner: "example-org/example-repo",
    url: "https://github.com/example-org/example-repo/pull/999",
  });
  w("pr-view.json", prView(head, baseHead));
  if (f.dirtyOnFinalVerify) {
    writeFileSync(join(dir, "dirty-on-final-verify"), "");
  }
  if (f.checkRunsHang) writeFileSync(join(dir, "check-runs-hang"), "");
  if (f.checkRunsSecondPageHangs)
    writeFileSync(join(dir, "check-runs-second-page-hangs"), "");
  if (f.checkRunsHangAfter !== undefined)
    writeFileSync(
      join(dir, "check-runs-hang-after"),
      String(f.checkRunsHangAfter),
    );
  if (f.mergeabilityUnreadable) writeFileSync(join(dir, "no-mergeability"), "");
  if (f.transientMergeabilityFailure) {
    writeFileSync(join(dir, "transient-failure"), "");
  }
  if (f.forgeRateLimited !== undefined)
    writeFileSync(join(dir, "rate-limited"), f.forgeRateLimited);
  // Every one of these drives the stub's SINGLE-FIELD `state` read — the one
  // drive-status.ts makes immediately ahead of the sweep — and the stub
  // evaluates them in a fixed order (`fails`, then `closed-always`, then
  // `closed-once`). A fixture setting two therefore gets whichever comes first
  // and silently models neither of the windows it asked for. Same rule, same
  // reason, and the same mechanism as the head-read-counter throw below: a
  // comment saying "never combine them" is a guard held in memory, which is the
  // thing this whole skill exists to replace (applied to the class, not only
  // the `Once`/`Always` pair, since `liveProbeFails` shares the identical
  // read).
  //
  // `stateChangesTo` is deliberately NOT in this set: it is layered behind
  // these branches on purpose and matches the multi-field snapshot read as
  // well, so it models a different thing rather than competing for one.
  const probeFlags = (
    [
      ["liveProbeFails", f.liveProbeFails],
      ["liveProbeSaysClosedOnce", f.liveProbeSaysClosedOnce],
      ["liveProbeSaysClosedAlways", f.liveProbeSaysClosedAlways],
    ] as const
  )
    .filter(([, on]) => on)
    .map(([name]) => name);
  if (probeFlags.length > 1) {
    throw new Error(
      `fixture sets ${probeFlags.join(" and ")}; they share the stub’s ` +
        "single-field `state` read, so the probe would target neither window",
    );
  }
  if (f.liveProbeFails) writeFileSync(join(dir, "live-probe-fails"), "");
  if (f.liveProbeSaysClosedOnce) {
    writeFileSync(join(dir, "live-probe-closed-once"), "");
  }
  if (f.snapshotUnreadable) writeFileSync(join(dir, "snapshot-unreadable"), "");
  if (f.pullEtag !== undefined)
    writeFileSync(join(dir, "pull-etag"), f.pullEtag);
  if (f.liveProbeSaysClosedAlways) {
    writeFileSync(join(dir, "live-probe-closed-always"), "");
  }
  if (f.stateChangesTo) {
    writeFileSync(
      join(dir, "state-changes-after"),
      String(f.stateChangesAfter ?? 1),
    );
    w("pr-view-state-changed.json", {
      number: 999,
      state: f.stateChangesTo,
      // The SAME head. A merge does not move it, and a fixture that moved it
      // too would let the head comparison catch the case the state read exists
      // to catch — a probe that passes for the wrong reason.
      headRefOid: head,
      headRefName: "feature/ENG-9999-probe",
      headRepositoryOwner: { login: f.headRepoOwner ?? "example-org" },
      headRepository: { name: "example-repo" },
      nameWithOwner: "example-org/example-repo",
    });
  }
  if (f.prViewUnreadableAfter !== undefined) {
    // ENFORCED, not documented: every one of these mechanisms consumes the
    // SAME `head-reads` counter in the stub — `still_on_head` reads head and
    // base together, and the mergeability/state recheck below rides that same
    // read — so a fixture setting more than one would have each advance it and
    // none fire where the test expects. A comment saying "never combine them"
    // is the kind of guard this whole skill exists to move out of memory and
    // into mechanism — so it throws instead.
    if (
      f.headMovesTo !== undefined ||
      f.baseMovesTo !== undefined ||
      f.mergeableMovesTo !== undefined ||
      f.stateMovesTo !== undefined ||
      f.isDraftMovesTo !== undefined
    ) {
      throw new Error(
        "fixture sets both prViewUnreadableAfter and one of headMovesTo/" +
          "baseMovesTo/mergeableMovesTo/stateMovesTo/isDraftMovesTo; they " +
          "share the stub’s head-read counter, so the probe would target " +
          "neither window",
      );
    }
    writeFileSync(
      join(dir, "pr-view-unreadable-after"),
      String(f.prViewUnreadableAfter),
    );
  }
  // `!== undefined`, not truthy: `baseMovesTo: ''` (modelling the recheck
  // coming back with an EMPTY baseRefOid) is a deliberate, valid fixture value
  // that a truthy check would silently treat as "not set".
  if (
    f.headMovesTo !== undefined ||
    f.baseMovesTo !== undefined ||
    f.mergeableMovesTo !== undefined ||
    f.stateMovesTo !== undefined ||
    f.isDraftMovesTo !== undefined
  ) {
    writeFileSync(
      join(dir, "head-moves-after"),
      String(f.headMovesAfter ?? f.baseMovesAfter ?? 1),
    );
    // The stub's counter fires on any read whose --json argument mentions
    // headRefOid — which is every read `still_on_head` makes, since it reads
    // head, isDraft and base together. So a base-only move (head unchanged), a
    // mergeability-only move, a state-only move and a draft-only flip all ride
    // the SAME counter as a head move; only the served fixture differs.
    w(
      "pr-view-moved.json",
      prView(
        f.headMovesTo ?? head,
        f.baseMovesTo ?? baseHead,
        f.mergeableMovesTo,
        f.stateMovesTo,
        f.isDraftMovesTo,
      ),
    );
  }
  w("repo-view.json", {
    owner: { login: "example-org" },
    name: "example-repo",
    nameWithOwner: "example-org/example-repo",
    url: "https://github.com/example-org/example-repo",
  });
  if (!f.checkRunsUnreadable)
    w("check-runs.json", {
      check_runs: [
        ...(f.checkRuns ?? [REVIEWER_RUN, DORMANT_ARM]),
        ...(f.withoutRequiredSuccess === true ? [] : REQUIRED_CI_RUNS),
      ].map((c, i) => ({
        ...c,
        head_sha: head,
        output: checkRunOutput(c),
        app: { slug: c.app },
        // DESCENDING: GitHub lists check-runs newest-first and the newest carries
        // the HIGHEST id, which is what the reduction orders by.
        id: 10000 - i,
        created_at: c.started ?? "2026-09-10T10:00:00Z",
        started_at: c.started,
      })),
    });
  w("workflow-runs.json", { workflow_runs: [] });
  w("timeline.json", []);
  w("reviews.json", f.reviews ?? []);
  w("metrics-meta.json", {
    data: {
      repository: {
        pullRequest: {
          number: 999,
          title: "fixture PR",
          state: f.prState ?? "OPEN",
          additions: 0,
          deletions: 0,
          changedFiles: 0,
          baseRefName: "develop",
          headRefOid: head,
          createdAt: "2026-09-10T10:00:00Z",
          mergedAt: null,
          mergeCommit: null,
        },
      },
    },
  });
  w("metrics-commits.json", {
    data: {
      repository: {
        pullRequest: {
          commits: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [],
          },
        },
      },
    },
  });
  const metricAuthors = [
    ...new Set(
      (f.threads ?? [])
        .filter((thread) => thread.bot)
        .map((thread) => thread.comments?.[0]?.author ?? "example-review[bot]"),
    ),
  ];
  w("metrics-reviews.json", {
    data: {
      repository: {
        pullRequest: {
          reviews: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: metricAuthors.map((author, index) => ({
              id: `review-${index}`,
              submittedAt: "2026-09-10T10:00:00Z",
              body: "review complete",
              commit: { oid: head },
              author: { login: author, __typename: "Bot" },
              comments: { pageInfo: { hasNextPage: false }, nodes: [] },
            })),
          },
        },
      },
    },
  });
  // An unreadable status API is modelled by removing the fixture, so the stub's
  // `cat` fails and `gh` exits non-zero — the shape a timeout or 403 takes.
  if (!f.statusesUnreadable) {
    w("status.json", { state: "success", statuses: f.statuses ?? [] });
    // A second page exists only when the test asks for one. `status.json` stays
    // page ONE, so an unpaginated read gets exactly what the real API gives it.
    if (f.statusesPage2) {
      w("status-all.json", {
        state: "success",
        statuses: [...(f.statuses ?? []), ...f.statusesPage2],
      });
    }
  }

  // Every real GitHub issue comment carries `updated_at`; the fixture does
  // too, so a probe can never pass merely because the field was absent.
  const stickyUpdatedAt = f.stickyUpdatedAt ?? DEFAULT_STICKY_UPDATED_AT;
  const comments: Array<{
    id: number;
    body: string;
    user: { login: string };
    author_association: string;
    updated_at: string;
  }> = [];
  if (f.reviewedSha !== null) {
    comments.push({
      id: 5165287731,
      body: stickyBody({
        sha: f.reviewedSha ?? head,
        backlog: f.backlog ?? f.backlogEntries !== undefined,
        ...(f.backlogEntries === undefined
          ? {}
          : { entries: f.backlogEntries }),
        ...(f.unanchoredSummary === undefined
          ? {}
          : { unanchored: f.unanchoredSummary }),
        ...(f.stickyRound === null ? { round: null } : {}),
      }),
      user: { login: "example-review[bot]" },
      author_association: "NONE",
      updated_at: stickyUpdatedAt,
    });
  }
  for (const body of f.decoyReviewerComments ?? []) {
    comments.push({
      id: 800 + comments.length,
      body,
      user: { login: "example-review[bot]" },
      author_association: "NONE",
      updated_at: stickyUpdatedAt,
    });
  }
  for (const fp of f.addressed ?? []) {
    comments.push({
      id: 900 + comments.length,
      body: `**wont-fix** — declined per the rubric.\n<!-- drive-pr-addressed: ${fp} -->`,
      user: { login: "example-user-2" },
      author_association: f.addressedBy ?? "OWNER",
      updated_at: stickyUpdatedAt,
    });
  }
  for (const { fingerprint, outcome } of f.durableAddressed ?? []) {
    comments.push({
      id: 925 + comments.length,
      body: `**${outcome}** — follow-up: https://example.invalid/issues/42\n<!-- drive-pr-addressed: ${fingerprint} -->`,
      user: { login: "example-user-2" },
      author_association: "OWNER",
      updated_at: stickyUpdatedAt,
    });
  }
  for (const { fingerprint, sha, outcome, round } of f.fixDependentAddressed ??
    []) {
    comments.push({
      id: 950 + comments.length,
      body: `**${outcome ?? "accepted"}** — fixed.\n<!-- drive-pr-addressed: ${fingerprint}@${sha}${round === undefined ? "" : `#${round}`} -->`,
      user: { login: "example-user-2" },
      author_association: "OWNER",
      updated_at: stickyUpdatedAt,
    });
  }
  w("issue-comments.json", comments);
  w(
    "pull-comments.json",
    (f.anchored ?? [".claude/agents/review-arbiter.md"]).map((p) => ({
      // `path` or `path:line` — the latter models an inline comment anchored to
      // a specific finding rather than merely to the file.
      path: p.includes(":") ? p.slice(0, p.lastIndexOf(":")) : p,
      line: p.includes(":")
        ? Number.parseInt(p.slice(p.lastIndexOf(":") + 1), 10)
        : null,
      body: `a finding\n<!-- ai-review-round: ${f.anchoredRound ?? STICKY_ROUND} -->`,
      user: { login: "example-review[bot]" },
    })),
  );
  if (f.sweepThreadListingFailsOnce) {
    writeFileSync(join(dir, "sweep-thread-listing-fails-once"), "");
  }
  const writers = new Set<string>();
  const writerAssociation = (value: string | undefined) =>
    value === "OWNER" || value === "MEMBER" || value === "COLLABORATOR";
  for (const comment of comments) {
    if (writerAssociation(comment.author_association))
      writers.add(comment.user.login);
  }
  for (const thread of f.threads ?? []) {
    const nodes = threadCommentNodes(thread);
    for (const [index, node] of nodes.entries()) {
      if (
        thread.comments?.[index]?.authorRepositoryWriter ??
        writerAssociation(String(node.authorAssociation))
      )
        writers.add((node.author as { login: string }).login);
    }
  }
  w("writers.json", [...writers].map(encodeURIComponent));
  w("threads.json", {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: (f.threads ?? []).map((t) => ({
              id: t.id,
              isResolved: t.isResolved ?? false,
              isOutdated: false,
              path: t.path ?? null,
              line: 1,
              originalLine: 1,
              comments: {
                pageInfo: { hasNextPage: false },
                nodes: threadCommentNodes(t, head),
              },
            })),
          },
        },
      },
    },
  });

  return { dir, stateDir };
}

export interface ProbeResult {
  exitCode: number;
  state: string;
  json: Record<string, unknown>;
  stderr: string;
}

/**
 * Run drive-status.ts against an ALREADY-WRITTEN fixture. Split out of `probe`
 * so a test that has to mutate the state dir first — parking an item, say —
 * shares one launcher with every other probe instead of hand-rolling a spawn.
 */
export async function probeIn(
  dir: string,
  stateDir: string,
  head: string = HEAD,
  extraArgs: string[] = [],
  opts: {
    once?: boolean;
    preload?: string;
    reconcile?: boolean;
    env?: Record<string, string>;
    /** The pull request argument: a number, a URL or a branch. */
    pr?: string;
    /** The working directory of the probe: a repository holding the heads. */
    cwd?: string;
  } = {},
): Promise<ProbeResult> {
  const args = [
    opts.pr ?? "999",
    "--json",
    ...(opts.once === false ? [] : ["--once"]),
    // The sweep is on in production, so it is on HERE, and a probe
    // that wants an isolated status evaluation opts out explicitly. This
    // used to be inverted, on the theory that making every probe pay for a
    // `reconcile-replied-threads.ts` spawn would push the `drive-pr-selftest`
    // hook past a budget it has already outgrown once.
    //
    // Both halves of that were wrong, and the second was MEASURED wrong on
    // this suite. Correctness first: an inverted
    // default silently moves every pre-existing probe onto the exceptional
    // path, so a change to sweep ordering, output, failure handling or state
    // mutation can break ordinary production invocations while the suite
    // stays green — which is exactly what happened when `--no-reconcile`
    // stopped vouching for a sweep it suppressed, and every probe reaching a
    // terminal verdict turned out to have been asserting the flagged path
    // all along. Then cost: flipping it measured FASTER, 346s against 426s
    // on the same machine, because the degrade those probes were taking
    // polls and retries where a real sweep just runs.  <!-- measured -->
    ...(opts.reconcile === false ? ["--no-reconcile"] : []),
    "--head",
    head,
    ...extraArgs,
  ];
  const script = join(SCRIPTS, "drive-status.ts");
  const argv =
    opts.preload === undefined
      ? scriptArgv(script, ...args)
      : [process.execPath, "--preload", opts.preload, script, ...args];
  const proc = Bun.spawn(argv, {
    env: {
      ...gitCleanEnv(),
      PATH: `${binDir}${delimiter}${process.env.PATH}`,
      DRIVE_PR_FIXTURES: dir,
      DRIVE_PR_STATE_DIR: stateDir,
      // Probes without a real repository cwd use synthetic HEAD/PREV tokens
      // that are not git objects, so disable the churn brake's blob read
      // unless the caller supplies a cwd or overrides DRIVE_PR_CHURN_ROUNDS.
      ...(opts.cwd === undefined ? { DRIVE_PR_CHURN_ROUNDS: "0" } : {}),
      ...opts.env,
    },
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const json = out.trim() ? JSON.parse(out) : {};
  return { exitCode, state: String(json.state ?? ""), json, stderr };
}

export async function probe(
  f: Fixture,
  extraArgs: string[] = [],
  /**
   * Drop `--once`, so the script takes its WAITING path. Only a state that is
   * genuinely terminal returns promptly then — a `4` polls to `--timeout` —
   * which is the difference a conflict probe has to be able to observe.
   */
  opts: { once?: boolean; env?: Record<string, string> } = {},
): Promise<ProbeResult> {
  const { dir, stateDir } = writeFixture(f);
  return probeIn(dir, stateDir, f.head ?? HEAD, extraArgs, opts);
}

/** Park an item before probing, to model an arbiter escalation. */
export async function park(
  stateDir: string,
  key: string,
  kind: "thread" | "finding",
  parkClass?: string,
) {
  const args = parkArgs(key, kind, parkClass);
  const proc = Bun.spawn(scriptArgv(join(SCRIPTS, "drive-state.ts"), ...args), {
    cwd: fixtureStateTree(stateDir),
    env: {
      ...gitCleanEnv(),
      DRIVE_PR_STATE_DIR: stateDir,
      DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
      JIG__dispatch__person: "maintainer",
    },
    stdin: Buffer.from(parkRecord("Did the arbiter escalate it", parkClass)),
    stdout: "pipe",
    stderr: "pipe",
  });
  await expectSpawnExited(proc, 0);
}

/**
 * Model completed ladder triage and an accepted disposition waiting for a
 * push. Thread holds name their reply; findings read their reason on stdin.
 */
export async function hold(
  stateDir: string,
  key: string,
  kind: "thread" | "finding",
  commentUrl = "https://github.com/o/r/pull/999#discussion_r1",
) {
  seedAcceptedLadder(stateDir, key);
  const proc = Bun.spawn(
    scriptArgv(
      join(SCRIPTS, "drive-state.ts"),
      "hold",
      "999",
      "--key",
      key,
      "--kind",
      kind,
      "--outcome",
      "accepted",
      ...(kind === "thread" ? ["--comment-url", commentUrl] : []),
    ),
    {
      cwd: fixtureStateTree(stateDir),
      env: {
        ...gitCleanEnv(),
        DRIVE_PR_STATE_DIR: stateDir,
        DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
      },
      stdin: kind === "finding" ? "pipe" : undefined,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (kind === "finding") {
    assert(proc.stdin, "finding child must expose its piped stdin");
    proc.stdin.write("fixed already; posting once pushed.");
    proc.stdin.end();
  }
  await expectSpawnExited(proc, 0);
}
