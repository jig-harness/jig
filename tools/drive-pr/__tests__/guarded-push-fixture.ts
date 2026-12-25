/**
 * Shared fixture for the drive-pr guarded-push test file: a stubbed `git` and
 * forge through which `guarded-push.ts` runs against a fixture pull request.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import { worktreeRoot } from "../../../packages/harness/src/skills/drive-pr/lib/state/actor.ts";
import {
  SCRIPTS,
  REPO_ROOT,
  HEAD,
  GIT_PUSH_FLAG_GUARD,
  type Fixture,
  binDir,
  writeFixture,
} from "./drive-pr-harness.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";

const shellPath = (p: string): string => p.replaceAll("\\", "/");

export interface PushOpts {
  localHead?: string;
  /** Fixture files to delete, modelling an API read that fails transiently. */
  unreadable?: string[];
  args?: string[];
  env?: Record<string, string>;
  /**
   * What `git remote get-url --push origin` answers. Defaults to this
   * repository; `null` makes the lookup FAIL, as an absent remote would.
   */
  pushUrl?: string | null;
  /**
   * More than one configured `remote.origin.pushurl`. `git push origin` writes
   * to EVERY one of them, so the guard has to check every one of them.
   */
  pushUrls?: string[];
  /**
   * The only remote name the stubbed `git remote get-url` answers for
   * (default `origin`); any other name fails as an unknown argument.
   */
  remote?: string;
  /** Seconds the stubbed `git push` blocks for, to exercise the deadline. */
  slowPushSec?: number;
  /** A native descendant waits for an explicit release after cancellation. */
  heldPush?: boolean;
  /**
   * Shell run by the stubbed `git push` AFTER any `slowPushSec` block and
   * BEFORE it reports success, from the repo root, with the environment
   * `guarded-push.ts` gave the push — the position and inheritance of a
   * pre-push hook. A non-zero status fails the push, as git does.
   */
  prePushHook?: string;
  /**
   * How the grandchild relates to its stdio. 'inline' keeps the captured
   * pipes open, so 'close' cannot fire until it dies. 'background' redirects
   * its own stdio and is waited on, so a SIGTERM'd bash exits AT ONCE and
   * 'close' fires while the descendant is still alive — the case that cancels
   * the escalation.
   */
  slowPushStyle?: "inline" | "background";
  /**
   * Called with the fixture's own `stateDir` before the subprocess spawns
   * — for probes that need to seed drive state (a tree lease)
   * the stubbed `git rev-parse --git-common-dir` in this harness would
   * otherwise never resolve to (it echoes the fixture's `localHead`, not a
   * real path, so `DRIVE_PR_STATE_DIR` must be set explicitly for such a
   * probe to reach the real directory at all).
   */
  seedState?: (stateDir: string) => void;
}

function pushWorkFixture(dir: string, opts: PushOpts): string[] {
  const heldChild = join(dir, "held-child.ts");
  // The child finds held-child.pid, release-child and survived beside
  // itself in `dir`, so its text is fixed and no path is written into code.
  if (opts.heldPush)
    writeFileSync(
      heldChild,
      [
        'import { writeFileSync, existsSync } from "node:fs";',
        'import { join } from "node:path";',
        'writeFileSync(join(import.meta.dir, "held-child.pid"), String(process.pid));',
        // A surviving child cannot finish until the test releases it after stop.
        'setInterval(() => { if (existsSync(join(import.meta.dir, "release-child"))) {',
        'writeFileSync(join(import.meta.dir, "survived"), ""); process.exit(0);',
        "} }, 20);",
      ].join("\n"),
    );
  return [
    // The GRANDCHILD writes its own marker, in one `sh -c`. Splitting it
    // into `sleep N` followed by a separate write makes the probe vacuous:
    // the write is bash's command, so killing bash alone stops it too, and
    // an absent marker proves nothing about the sleep. Here bash dies and
    // the orphaned `sh` still writes — unless the signal reached the whole
    // group. `sh` inherits bash's group, so that is exactly the difference
    // being measured.
    ...(opts.heldPush
      ? [
          `"${shellPath(process.execPath)}" "${shellPath(heldChild)}"${opts.slowPushStyle === "background" ? " >/dev/null 2>&1 &" : ""}`,
          ...(opts.slowPushStyle === "background" ? ["wait"] : []),
        ]
      : []),
    ...(opts.slowPushSec && !opts.heldPush
      ? opts.slowPushStyle === "background"
        ? [
            // `trap "" TERM` is what makes this probe about the
            // ESCALATION rather than about the first signal: the group
            // SIGTERM reaches this grandchild too, so without the trap it
            // dies there and the SIGKILL path is never exercised (this
            // probe passed against the unfixed code until the trap was
            // added). Only an untrappable SIGKILL can stop it now.
            `sh -c 'trap "" TERM; sleep ${opts.slowPushSec}; : > "${join(dir, "survived")}"' >/dev/null 2>&1 &`,
            "wait",
          ]
        : [`sh -c 'sleep ${opts.slowPushSec}; : > "${join(dir, "survived")}"'`]
      : []),
  ];
}

export async function guardedPush(f: Fixture, opts: PushOpts = {}) {
  const localHead = opts.localHead ?? f.head ?? HEAD;
  const { dir, stateDir } = writeFixture(f);
  opts.seedState?.(stateDir);
  for (const name of opts.unreadable ?? []) {
    rmSync(join(dir, name), { force: true });
  }
  // `git` is stubbed alongside `gh` so the probe never touches a real repo.
  // It must answer `rev-parse HEAD` truthfully: guarded-push.ts compares that
  // SHA against the PR head afterwards to prove the PR actually advanced. It
  // must also answer `remote get-url --push origin`, which is how the script
  // learns where the push would ACTUALLY land — `gh repo view` answers a
  // different question and can disagree.
  const pushUrl =
    opts.pushUrl === undefined
      ? "git@github.com:example-org/example-repo.git"
      : opts.pushUrl;
  const pushUrls = opts.pushUrls ?? (pushUrl === null ? null : [pushUrl]);
  const gitStub = join(dir, "bin");
  mkdirSync(gitStub, { recursive: true });
  const p = join(gitStub, "git");
  writeFakeProgram(
    join(gitStub, "ssh"),
    '#!/usr/bin/env sh\nprintf "hostname github.com\\n"\n',
  );
  // Exactly the root `ACTOR` was derived from, in git's own spelling.
  const toplevel = shellPath(await worktreeRoot());
  const hookFile = join(dir, "pre-push-hook.sh");
  if (opts.prePushHook) writeFileSync(hookFile, opts.prePushHook);
  writeFakeProgram(
    p,
    [
      "#!/usr/bin/env bash",
      'case "$1" in',
      '  rev-parse) case "$*" in "rev-parse HEAD"|"rev-parse --git-dir"|"rev-parse --git-common-dir"|"rev-parse --show-toplevel") ;; *) echo "git rev-parse: unknown argument: $*" >&2; exit 2 ;; esac ;;',
      '  config) [ "$*" = "config --get core.sshCommand" ] || { echo "git config: unknown argument: $*" >&2; exit 2; }; exit 1 ;;',
      `  remote) [ "$*" = "remote get-url --push --all ${opts.remote ?? "origin"}" ] || { echo "git remote: unknown argument: $*" >&2; exit 2; } ;;`,
      `  push) ${GIT_PUSH_FLAG_GUARD} ;;`,
      '  *) echo "unexpected fake git command: $*" >&2; exit 2 ;;',
      "esac",
      // `--show-toplevel` specifically, BEFORE the generic `rev-parse`
      // catch-all below: `resolveActor()` (`worktreeRoot()`) calls exactly
      // this to derive the actor id a seeded tree lease is
      // keyed by. Answering it with the fixture's own `localHead` instead
      // of a real path — what the generic branch does for every other
      // `rev-parse` subcommand — would derive a DIFFERENT actor than the
      // one this suite's own `ACTOR` constant resolved, so a probe that
      // seeds a lease under `ACTOR` would look for it under a path this
      // process can never compute, and read as absent unconditionally.
      `if [ "\${1:-}" = "rev-parse" ] && [ "\${2:-}" = "--show-toplevel" ]; then echo "${toplevel}"; exit 0; fi`,
      `if [ "\${1:-}" = "rev-parse" ]; then echo "${localHead}"; exit 0; fi`,
      'if [ "${1:-}" = "remote" ]; then',
      pushUrls === null
        ? "  echo \"error: No such remote 'origin'\" >&2; exit 128"
        : `  printf '%s\\n' ${pushUrls.map((u) => `"${u}"`).join(" ")}; exit 0`,
      "fi",
      ...pushWorkFixture(dir, opts),
      ...(opts.prePushHook
        ? [
            `(cd "${REPO_ROOT}" && sh "${hookFile}") || { echo "error: failed to push some refs" >&2; exit 1; }`,
          ]
        : []),
      'echo "PUSHED $*" >&2',
      'echo "   abc..def  HEAD -> main"',
    ].join("\n"),
  );
  const proc = Bun.spawn(
    scriptArgv(join(SCRIPTS, "guarded-push.ts"), ...(opts.args ?? ["999"])),
    {
      env: {
        ...process.env,
        PATH: `${gitStub}${delimiter}${binDir}${delimiter}${process.env.PATH}`,
        DRIVE_PR_FIXTURES: dir,
        // Keep the post-push verification poll short in tests; production
        // defaults to 10 × 6s to ride out replication lag.
        DRIVE_PR_PUSH_VERIFY_TRIES: "2",
        DRIVE_PR_PUSH_VERIFY_INTERVAL: "1",
        // ALWAYS, not only when a probe asks to seed drive state: the git
        // stub above answers ANY `rev-parse` (including `--git-common-dir`)
        // with `localHead`, so without this override `resolveFenceContext`
        // would resolve a garbage common directory rather than this
        // fixture's clone, and the fences would judge (and take their locks
        // in) a database no probe seeded. Both vars, never one alone — an
        // override without its identity token fails closed, which would make
        // every probe here measure that refusal instead of whatever the probe
        // actually tests.
        DRIVE_PR_STATE_DIR: stateDir,
        DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
        ...(opts.env ?? {}),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stderr, stdout, exitCode] = await Promise.all([
    new Response(proc.stderr).text(),
    new Response(proc.stdout).text(),
    proc.exited,
  ]);
  return {
    stderr,
    stdout,
    exitCode,
    survivorMarker: join(dir, "survived"),
    heldPid: join(dir, "held-child.pid"),
    releaseChild: join(dir, "release-child"),
  };
}
