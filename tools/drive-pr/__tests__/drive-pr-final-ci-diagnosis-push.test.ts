import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { CI_REPAIR_SPENT_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import {
  gitCleanEnv,
  makeScratchRepo,
  scratchClean,
  writeFixture as rawFixture,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import { state } from "./drive-loop-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";
import {
  writeFixture,
  DIAGNOSING_DRIVE_TIMEOUT,
  failingHead,
  diagnosisPass,
  driveWithDiagnosis,
  oneRepair,
} from "./final-ci-fixture.ts";

useDrivePrSuite();
setDefaultTimeout(120_000);

describe("drive.ts loop control", () => {
  it(
    "stops with the diagnosis and tracker key when the diagnosing repair cannot push a fix",
    async () => {
      const { dir, stateDir } = writeFixture(failingHead(scratchClean.head));
      const result = await runDriveIn(
        dir,
        stateDir,
        [...driveWithDiagnosis, ...diagnosisPass("exit 1")],
        undefined,
        { env: oneRepair },
      );
      expectSpawnExit({ ...result, stdout: null }, CI_REPAIR_SPENT_EXIT);
      expect(result.stderr).toContain(
        "issue #42. The local gate skipped the CI comparison.",
      );
      const stored = await state(stateDir, ["get", "999"]);
      expectSpawnExit(stored, 0);
      expect(JSON.parse(stored.stdout).ciActions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            detail: expect.stringContaining(
              `diagnosis: head ${scratchClean.head}: issue #42.`,
            ),
          }),
        ]),
      );
    },
    DIAGNOSING_DRIVE_TIMEOUT,
  );

  it(
    "continues the drive on the head pushed by the diagnosing repair",
    async () => {
      const tree = makeScratchRepo("ci-diagnosis-push");
      const git = (...args: string[]) => {
        const spawn = Bun.spawnSync(["git", ...args], {
          cwd: tree.dir,
          env: gitCleanEnv(),
        });
        expectSpawnExit(spawn, 0);
        return spawn.stdout.toString().trim();
      };
      git("commit", "--allow-empty", "-qm", "CI repair");
      const pushedHead = git("rev-parse", "HEAD");
      git("reset", "--hard", tree.head);
      const red = rawFixture(failingHead(tree.head), tree.dir);
      const green = rawFixture({ head: pushedHead }, tree.dir);
      const result = await runDriveIn(
        red.dir,
        red.stateDir,
        [
          ...driveWithDiagnosis,
          ...diagnosisPass(`git reset --hard "$FIXED_HEAD"
          for name in pr-view check-runs issue-comments; do
            cp "$FIXED_EVIDENCE/$name.json" "$DRIVE_PR_FIXTURES/$name.json"
          done
          printf '{"diagnosis":"The local gate skipped the CI comparison.","issue":"#42","pushedHead":"%s"}\\n' "$FIXED_HEAD" > "$DRIVE_PR_CI_DIAGNOSIS_REPORT"`),
        ],
        tree.dir,
        {
          env: {
            ...oneRepair,
            FIXED_HEAD: pushedHead,
            FIXED_EVIDENCE: green.dir,
          },
        },
      );
      expectSpawnExit({ ...result, stdout: null }, 0);
      expect(result.stderr).toContain(
        `The pull request moved to ${pushedHead}`,
      );
    },
    DIAGNOSING_DRIVE_TIMEOUT,
  );
});
