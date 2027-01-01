/** A scratch repository and forge for the tests of the required-check policy. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { scopedStateDir } from "./scoped-state-dir.ts";

export const HEAD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const CI_HOLD = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/ci-hold.ts",
);
/** The scratch directories to remove after the tests. */
export const roots: string[] = [];

export const STACKED_ON_MAIN = JSON.stringify([
  {
    number: 998,
    url: "https://github.com/acme/widgets/pull/998",
    headRefName: "release",
    baseRefName: "main",
    isCrossRepository: false,
  },
]);

/**
 * A repository without a hold label. Its pull request targets `release`,
 * whose protection requires `gate-passed` through classic protection and
 * `lint` through a ruleset; the repository's own base branch, `main`, would
 * require something else. The fake `gh` refuses label edits and timeline
 * reads: neither may happen without a hold.
 */
export function noHoldRepo(opts: {
  overlay: string;
  runs: object[];
  labels?: string;
  statuses?: object[];
  /**
   * `fail`: the protection read is refused; `none`: nothing is protected;
   * `pinned`: classic protection pins `gate-passed` to app 15368;
   * `two-pins`: a ruleset also pins `gate-passed`, to app 99;
   * `pinned-pair`: as `pinned`, and a ruleset pins `lint` to app 15368 too.
   */
  protection?: "fail" | "none" | "pinned" | "two-pins" | "pinned-pair";
  /** The bot account behind each status, by context, for the status list. */
  creators?: Record<string, string>;
  /** Raw status-list records; unset, derived from `creators` and `statuses`. */
  statusList?: object[];
  /** `fail`: the pull request's base branch cannot be read. */
  base?: "fail";
  /**
   * The open pull requests, as `gh pr list` returns them; `fail`: the list
   * cannot be read. Unset, none. Under `STACKED_ON_MAIN`, `main`'s
   * protection answers and requires `trunk-gate`.
   */
  pulls?: string;
  /** Raw `--slurp`ed timeline pages; unset, a timeline read is refused. */
  timeline?: string;
}): {
  env: Record<string, string | undefined>;
  log: string;
  stateDir: string;
} {
  const root = mkdtempSync(join(tmpdir(), "drive-pr-ci-policy-"));
  roots.push(root);
  const bin = join(root, "bin");
  const stateDir = scopedStateDir(join(root, "state"));
  Bun.spawnSync(["mkdir", "-p", bin, stateDir]);
  const overlay = join(root, "overlay.yaml");
  writeFileSync(overlay, opts.overlay);
  const log = join(root, "gh.log");
  const checkRuns = JSON.stringify([{ check_runs: opts.runs }]);
  const statuses = JSON.stringify([{ statuses: opts.statuses ?? [] }]);
  const branch =
    opts.protection === "fail"
      ? `echo 'gh: Resource not accessible by integration (HTTP 403)' >&2; exit 1`
      : opts.protection === "none"
        ? `printf '%s\\n' '{"name":"release","protected":false}'`
        : opts.protection === "pinned" ||
            opts.protection === "two-pins" ||
            opts.protection === "pinned-pair"
          ? `printf '%s\\n' '{"name":"release","protection":{"enabled":true,"required_status_checks":{"checks":[{"context":"gate-passed","app_id":15368}],"contexts":["gate-passed"],"enforcement_level":"non_admins"}}}'`
          : `printf '%s\\n' '{"name":"release","protection":{"enabled":true,"required_status_checks":{"contexts":["gate-passed"]}}}'`;
  const rules =
    opts.protection === "none"
      ? `printf '%s\\n' '[[]]'`
      : opts.protection === "two-pins"
        ? `printf '%s\\n' '[[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"lint"},{"context":"gate-passed","integration_id":99}]}}]]'`
        : opts.protection === "pinned-pair"
          ? `printf '%s\\n' '[[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"lint","integration_id":15368}]}}]]'`
          : `printf '%s\\n' '[[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"lint"}]}}]]'`;
  const statusList = JSON.stringify([
    opts.statusList ??
      Object.entries(opts.creators ?? {}).map(([context, login], index) => ({
        id: index + 1,
        context,
        state:
          (
            opts.statuses?.find(
              (status) => (status as { context?: string }).context === context,
            ) as { state?: string } | undefined
          )?.state ?? "success",
        creator: { login, type: "Bot" },
      })),
  ]);
  const stacked = opts.pulls === STACKED_ON_MAIN;
  const gh = join(bin, "gh");
  writeFakeProgram(
    gh,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  "pr view 999 --json state,headRefOid,labels")
    printf '%s\\n' '{"state":"OPEN","headRefOid":"${HEAD}","labels":${opts.labels ?? "[]"}}' ;;
  "pr view 999 --json baseRefName -q .baseRefName")
    ${opts.base === "fail" ? "echo 'gh: HTTP 502' >&2; exit 1" : "printf '%s\\n' release"} ;;
  "api --paginate --slurp repos/{owner}/{repo}/issues/999/timeline?per_page=100")
    ${opts.timeline === undefined ? 'echo "no timeline read without a hold" >&2; exit 2' : `printf '%s\\n' '${opts.timeline}'`} ;;
  "api repos/{owner}/{repo}/branches/release")
    ${branch} ;;
  "api --paginate --slurp repos/{owner}/{repo}/rules/branches/release?per_page=100")
    ${rules} ;;
  "pr list --state open --limit 1000 --json number,url,headRefName,baseRefName,isCrossRepository")
    ${opts.pulls === "fail" ? "echo 'gh: HTTP 502' >&2; exit 1" : `printf '%s\\n' '${opts.pulls ?? "[]"}'`} ;;
  "api repos/{owner}/{repo}/branches/main")
    ${stacked ? `printf '%s\\n' '{"name":"main","protection":{"enabled":true,"required_status_checks":{"contexts":["trunk-gate"]}}}'` : `echo "the repository's base branch is not this pull request's base" >&2; exit 2`} ;;
  "api --paginate --slurp repos/{owner}/{repo}/rules/branches/main?per_page=100")
    ${stacked ? `printf '%s\\n' '[[]]'` : `echo "the repository's base branch is not this pull request's base" >&2; exit 2`} ;;
  "api --paginate --slurp repos/{owner}/{repo}/commits/${HEAD}/check-runs?per_page=100")
    printf '%s\\n' '${checkRuns}' ;;
  "api --paginate --slurp repos/{owner}/{repo}/commits/${HEAD}/status?per_page=100")
    printf '%s\\n' '${statuses}' ;;
  "api --paginate --slurp repos/{owner}/{repo}/commits/${HEAD}/statuses?per_page=100")
    printf '%s\\n' '${statusList}' ;;
  "api apps/github-actions -q .id") printf '%s\\n' 15368 ;;
  "api apps/impostor -q .id") printf '%s\\n' 99 ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
`,
  );
  return {
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      JIG_OVERLAY: overlay,
      DRIVE_PR_STATE_DIR: stateDir,
      DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
      DRIVE_PR_ALLOW_TEST_CI_HOLD_SEED: "1",
    },
    log,
    stateDir,
  };
}

export function run(
  env: Record<string, string | undefined>,
  args: string[],
  cwd?: string,
): { code: number | null; stdout: string; stderr: string } {
  const result = Bun.spawnSync(
    scriptArgv(CI_HOLD, ...args, "999", "--expect-head", HEAD),
    {
      ...(cwd === undefined ? {} : { cwd }),
      env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

export const DERIVED = "repository:\n  base_branch: main\n";

export function checkRun(
  name: string,
  conclusion: string | null,
  id: number,
  app = "github-actions",
  appId = 15368,
): object {
  return {
    id,
    name,
    head_sha: HEAD,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    started_at: "2026-09-10T10:01:00Z",
    app: { id: appId, slug: app },
  };
}

export function seedHold(
  env: Record<string, string | undefined>,
  phase: "held" | "released",
  eventId: string,
): void {
  const seeded = Bun.spawnSync(
    scriptArgv(
      join(
        import.meta.dir,
        "../../../packages/harness/src/skills/drive-pr/drive-state.ts",
      ),
      "set-ci-hold",
      "999",
      "--set",
      phase,
      "--event-id",
      eventId,
      "--head",
      HEAD,
      "--actor-name",
      "drive-user",
      "--created-at",
      "2026-09-10T10:00:00Z",
      "--check-run-watermark",
      "42",
    ),
    { env, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(seeded, 0);
}
