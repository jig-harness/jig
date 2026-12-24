/**
 * The environment every drive-pr suite probe starts from: the calling process's
 * environment minus inherited git pointers, drive/pass variables and harness
 * identity the real session carries. `gitCleanEnv` in drive-pr-harness.ts
 * wraps this with the suite's own child overrides and scratch home.
 */
import { isAbsolute, relative, sep } from "node:path";

/**
 * The preload's scoped handoff and mailbox defaults sit under the per-process
 * temp scope; they are not a live drive's values, so this keeps them for
 * probes outside `useDrivePrSuite()`, whose own per-file directories replace
 * them.
 * `DRIVE_PR_STATE_DIR` stays scrubbed: this suite pins `$HOME` to its scratch
 * home, so its default state root is already scratch, and presenting an
 * override without the database identity token would fail the mutation fence
 * closed. A test that sets any of these explicitly still wins.
 */
const SCOPED_DRIVE_DIRS = new Set([
  "DRIVE_PR_HANDOFF_DIR",
  "DRIVE_PR_MAILBOX_DIR",
]);
function inTestTempScope(value: string): boolean {
  const scope = process.env.JIG_TEST_TMPDIR;
  if (scope === undefined || scope === "") return false;
  const rel = relative(scope, value);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

export function cleanDrivePrEnv(
  source: Record<string, string | undefined>,
  suiteEnv: Record<string, string>,
  home: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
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
    const scopedDriveDir =
      v !== undefined && SCOPED_DRIVE_DIRS.has(k) && inTestTempScope(v);
    if (
      (/^(GIT_|DRIVE_PR_)/.test(k) && !scopedDriveDir) ||
      /^(CLAUDE_PID|CLAUDE_STUB_VERSION|CLAUDE_CODE_(EXECPATH|VERSION)|ANTHROPIC_BASE_URL|JIG_PROVIDER_IDENTITY)$/.test(
        k,
      ) ||
      v === undefined
    ) {
      continue;
    }
    env[k] = v;
  }
  // Restore only overrides owned by `useDrivePrSuite()`, including its empty
  // transcript roots; inherited drive state stays scrubbed.
  Object.assign(env, suiteEnv);
  // Set AFTER the copy, unconditionally, so it wins over whatever the real
  // process.env carries — see the suite home's own doc comment for why.
  env.HOME = home;
  // Windows' home directory is USERPROFILE, not HOME.
  env.USERPROFILE = home;
  return env;
}
