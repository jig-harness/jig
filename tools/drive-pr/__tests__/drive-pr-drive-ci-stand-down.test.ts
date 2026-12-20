/**
 * drive-pr suite: drive.ts and the CI passes it dispatches on a red final
 * verdict read open review threads the same way. The drive's thread scope
 * reaches the pass's gate, and a `ci-repair` or `ci-diagnose` pass that stands
 * down because review work appeared is routed to a review round without
 * spending the head's CI-repair budget or its diagnosis.
 * Shared fixtures live in drive-pr-harness.ts and drive-loop-harness.ts.
 */

import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { CI_REPAIR_SPENT_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import {
  DORMANT_ARM,
  type FixtureThread,
  REVIEWER_RUN,
  SCRIPTS,
  scratchClean,
  writeFixture as rawFixture,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import { FAILING_RUN, state } from "./drive-loop-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";

const writeFixture = (f: Parameters<typeof rawFixture>[0]) =>
  rawFixture(f, scratchClean.dir);

useDrivePrSuite();

/** Each drive below runs several passes and status reads. */
const DRIVE_TIMEOUT = 180_000;

const failing = (threads: FixtureThread[]) => ({
  threads,
  head: scratchClean.head,
  reviewedSha: scratchClean.head,
  checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
});

/** The pass's own gate, as drive-pr SKILL.md § 1 runs it, printing its state. */
const PASS_GATE = `gate=$("${process.execPath}" "${join(SCRIPTS, "drive-status.ts")}" 999 --json --once --bump-attempt | jq -r .state); echo "PASS_GATE=$gate" >&2`;

/**
 * A pass script that numbers its calls in the state directory, prints its
 * task, and runs the step the call's number selects (`*` for the rest).
 */
const numberedPass = (steps: Record<string, string>, scope = "") => [
  "sh",
  "-c",
  `: pass for 999 ${scope}
n=$(cat "$DRIVE_PR_STATE_DIR/.calls" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$DRIVE_PR_STATE_DIR/.calls"
echo "PASS $n TASK=$DRIVE_PR_ROUND_TASK" >&2
case "$n" in
${Object.entries(steps)
  .map(([n, body]) => `  ${n}) ${body} ;;`)
  .join("\n")}
esac`,
];

/** Copy another fixture's review threads over the live fixture's. */
const threadsFrom = (variable: string) =>
  `cp "$${variable}/threads.json" "$DRIVE_PR_FIXTURES/threads.json"`;

describe("drive.ts and its CI passes judge review threads alike", () => {
  it(
    "hands a --bots-only drive's thread scope to the CI pass's gate",
    async () => {
      // The only open thread was started by a person's account: the
      // --bots-only drive does not count it, and neither may its pass.
      const { dir, stateDir } = writeFixture(
        failing([
          {
            id: "PRRT_person",
            path: "a.ts",
            bot: false,
            comments: [
              {
                author: "example-person",
                authorAssociation: "MEMBER",
                body: "a question for the author",
                bot: false,
              },
            ],
          },
        ]),
      );
      const green = writeFixture({
        ...failing([]),
        checkRuns: [REVIEWER_RUN, DORMANT_ARM],
      });
      const r = await runDriveIn(
        dir,
        stateDir,
        [
          "--bots-only",
          "--keep-draft",
          "--no-head-sync",
          "--",
          // A pass whose gate matches its task repairs CI (the checks turn
          // green); one whose gate does not stands down, as § 1 tells it to.
          ...numberedPass(
            {
              "*": `${PASS_GATE}; if [ "$gate" = CONVERGED ]; then cp "$GREEN_FIXTURE/check-runs.json" "$DRIVE_PR_FIXTURES/check-runs.json"; elif [ "$DRIVE_PR_ROUND_TASK" = ci-diagnose ]; then printf '%s\\n' '{"standDown":true}' > "$DRIVE_PR_CI_DIAGNOSIS_REPORT"; fi; exit 0`,
            },
            "--bots-only",
          ),
        ],
        undefined,
        {
          env: { DRIVE_PR_CI_REPAIR_ROUNDS: "1", GREEN_FIXTURE: green.dir },
        },
      );
      expect(r.stderr).toContain("PASS 1 TASK=ci-repair");
      expect(r.stderr).toContain("PASS_GATE=CONVERGED");
      expect(r.stderr).not.toContain("PASS_GATE=ROUND_READY");
      expect(r.stderr).not.toContain("Running diagnosing CI repair");
      expectSpawnExit({ ...r, stdout: null }, 0);
    },
    DRIVE_TIMEOUT,
  );

  it(
    "routes a ci-repair pass that stood down for review work to a review round, uncharged",
    async () => {
      const base = writeFixture(failing([]));
      // Copies to restore from: the drive's own fixture is rewritten in place.
      const clean = writeFixture(failing([]));
      const review = writeFixture(
        failing([{ id: "PRRT_new", path: "a.ts", bot: true }]),
      );
      const r = await runDriveIn(
        base.dir,
        base.stateDir,
        [
          "--keep-draft",
          "--no-head-sync",
          "--",
          ...numberedPass({
            // A finding arrives while the repair pass runs: its gate reads
            // ROUND_READY and it stands down without a push.
            1: `${threadsFrom("REVIEW_FIXTURE")}; ${PASS_GATE}; exit 0`,
            // The review round answers it.
            2: `${threadsFrom("CLEAN_FIXTURE")}; exit 0`,
            "*": "exit 3",
          }),
        ],
        undefined,
        {
          env: {
            DRIVE_PR_CI_REPAIR_ROUNDS: "1",
            REVIEW_FIXTURE: review.dir,
            CLEAN_FIXTURE: clean.dir,
          },
        },
      );
      expect(r.stderr).toContain("PASS 1 TASK=ci-repair");
      expect(r.stderr).toContain("PASS_GATE=ROUND_READY");
      expect(r.stderr).toContain("The CI-repair pass stood down on head");
      expect(r.stderr).toContain("No CI-repair charge");
      // The next dispatch is a review round, not another CI pass.
      expect(r.stderr).toContain("PASS 2 TASK=\n");
      // The budget was untouched: the repair after the review round is
      // still the head's first, and only it is charged.
      expect(r.stderr.match(/Running CI-repair pass 1\/1/g)?.length).toBe(2);
      expect(r.stderr.match(/Charged CI repair/g)?.length).toBe(1);
      expect(r.stderr.indexOf("Charged CI repair")).toBeGreaterThan(
        r.stderr.indexOf("PASS 3 TASK=ci-repair"),
      );
    },
    DRIVE_TIMEOUT,
  );

  it(
    "charges a ci-repair pass that failed even when review work arrived meanwhile",
    async () => {
      const base = writeFixture(failing([]));
      const clean = writeFixture(failing([]));
      const review = writeFixture(
        failing([{ id: "PRRT_new", path: "a.ts", bot: true }]),
      );
      const r = await runDriveIn(
        base.dir,
        base.stateDir,
        [
          "--keep-draft",
          "--no-head-sync",
          "--",
          ...numberedPass({
            1: `${threadsFrom("REVIEW_FIXTURE")}; ${PASS_GATE}; exit 1`,
            2: `${threadsFrom("CLEAN_FIXTURE")}; exit 0`,
            "*": "exit 3",
          }),
        ],
        undefined,
        {
          env: {
            DRIVE_PR_CI_REPAIR_ROUNDS: "1",
            REVIEW_FIXTURE: review.dir,
            CLEAN_FIXTURE: clean.dir,
          },
        },
      );
      expect(r.stderr).not.toContain("The CI-repair pass stood down on head");
      expect(r.stderr).toContain("Charged CI repair");
    },
    DRIVE_TIMEOUT,
  );

  it(
    "routes a ci-diagnose stand-down for review work to a review round, keeping the head's diagnosis and stand-down count",
    async () => {
      const base = writeFixture(failing([]));
      // Copies to restore from: the drive's own fixture is rewritten in place.
      const clean = writeFixture(failing([]));
      const review = writeFixture(
        failing([{ id: "PRRT_new", path: "a.ts", bot: true }]),
      );
      const r = await runDriveIn(
        base.dir,
        base.stateDir,
        [
          "--keep-draft",
          "--no-head-sync",
          "--",
          ...numberedPass({
            // The one ordinary repair the budget allows changes nothing.
            1: "exit 0",
            // The diagnosing pass's gate reads the new finding.
            2: `${threadsFrom("REVIEW_FIXTURE")}; ${PASS_GATE}; printf '%s\\n' '{"standDown":true,"threads":["PRRT_new"]}' > "$DRIVE_PR_CI_DIAGNOSIS_REPORT"; exit 0`,
            3: `${threadsFrom("CLEAN_FIXTURE")}; exit 0`,
            "*": `printf '%s\\n' '{"diagnosis":"second try","issue":"#42"}' > "$DRIVE_PR_CI_DIAGNOSIS_REPORT"; exit 0`,
          }),
        ],
        undefined,
        {
          env: {
            DRIVE_PR_CI_REPAIR_ROUNDS: "1",
            REVIEW_FIXTURE: review.dir,
            CLEAN_FIXTURE: clean.dir,
          },
        },
      );
      expect(r.stderr).toContain("PASS 2 TASK=ci-diagnose");
      expect(r.stderr).toContain("PASS_GATE=ROUND_READY");
      expect(r.stderr).toContain(
        "for open review work the driver's read confirms (threads: PRRT_new)",
      );
      expect(r.stderr).toContain("PASS 3 TASK=\n");
      // The head's diagnosis stayed unspent: a second diagnosing pass ran.
      expect(r.stderr.match(/Running diagnosing CI repair/g)?.length).toBe(2);
      expect(r.stderr).toContain("PASS 4 TASK=ci-diagnose");
      expect(r.stderr).toContain("issue #42. second try");
      expectSpawnExit({ ...r, stdout: null }, CI_REPAIR_SPENT_EXIT);
      const stored = await state(base.stateDir, ["get", "999"]);
      expectSpawnExit(stored, 0);
      const details = (
        JSON.parse(stored.stdout).ciActions as Array<{ detail: string }>
      ).map((action) => action.detail);
      // No stand-down was counted against the head.
      expect(details.some((detail) => detail.includes("[stood down"))).toBe(
        false,
      );
    },
    DRIVE_TIMEOUT,
  );
});
