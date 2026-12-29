import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { CI_REPAIR_SPENT_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import { parkRecord } from "./park-record-fixture.ts";
import {
  binDir,
  REVIEWER_RUN,
  DORMANT_ARM,
  gitCleanEnv,
  scratchClean,
  park,
  SCRIPTS,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import { FAILING_RUN } from "./drive-loop-harness.ts";
import { runDrive } from "./scratch-policy.ts";
import { DIAGNOSING_DRIVE_TIMEOUT, writeFixture } from "./final-ci-fixture.ts";

useDrivePrSuite();
setDefaultTimeout(120_000);

describe("drive.ts loop control", () => {
  it(
    "rejects a diagnosing repair report with a malformed tracker issue",
    async () => {
      // The pass exits 0 but changes nothing, so the drive re-gates onto the
      // identical red verdict. Budget 1 grants one ordinary repair before diagnosis.
      const r = await runDrive(
        {
          threads: [],
          head: scratchClean.head,
          reviewedSha: scratchClean.head,
          checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
        },
        [
          "--keep-draft",
          "--no-head-sync",
          "--",
          "sh",
          "-c",
          ': pass for 999; if [ "$DRIVE_PR_ROUND_TASK" = ci-diagnose ]; then echo "diagnosing now" >&2; printf \'%s\\n\' \'{"diagnosis":"the local gate ran no tests","issue":"not a key"}\' > "$DRIVE_PR_CI_DIAGNOSIS_REPORT"; fi',
        ],
        undefined,
        { env: { DRIVE_PR_CI_REPAIR_ROUNDS: "1" } },
      );
      expect(r.stderr).toContain("Running CI-repair pass 1/1");
      expect(r.stderr).toContain("diagnosing now");
      expect(r.stderr).toContain(
        "a diagnosis and either a tracker issue key or an open park key",
      );
      expectSpawnExit({ ...r, stdout: null }, CI_REPAIR_SPENT_EXIT);
    },
    DIAGNOSING_DRIVE_TIMEOUT,
  );

  // A pass that omits the issue key must name an open park in drive state.
  const FILING_KEY = "ci-diagnosis-filing";
  const diagnoseOnly = (body: string) => [
    "sh",
    "-c",
    `: pass for 999; if [ "$DRIVE_PR_ROUND_TASK" = ci-diagnose ]; then echo "diagnosing now" >&2; ${body}; fi`,
  ];
  const diagnoseOnRed = async (pass: string[]) =>
    await runDrive(
      {
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM, FAILING_RUN],
      },
      ["--keep-draft", "--no-head-sync", "--", ...pass],
      undefined,
      {
        env: {
          DRIVE_PR_CI_REPAIR_ROUNDS: "1",
          JIG__dispatch__person: "maintainer",
        },
      },
    );

  it(
    "keeps the diagnosis of a report that parked the issue filing",
    async () => {
      // The pass exits 0 but changes nothing, so the drive re-gates onto the
      // identical red verdict. Budget 1 grants one ordinary repair before diagnosis.
      const record = join(
        mkdtempSync(join(tmpdir(), "diagnosis-park-")),
        "record.json",
      );
      writeFileSync(
        record,
        parkRecord(
          "File the recurring CI cause as a tracker issue",
          "human-decision",
        ),
      );
      const r = await diagnoseOnRed(
        diagnoseOnly(
          `"${join(SCRIPTS, "drive-state.ts")}" park 999 --key ${FILING_KEY} --kind finding --class human-decision < "${record}" && printf '%s\\n' '{"diagnosis":"the local gate ran no tests","parked":"${FILING_KEY}"}' > "$DRIVE_PR_CI_DIAGNOSIS_REPORT"`,
        ),
      );
      expect(r.stderr).toContain("Running CI-repair pass 1/1");
      expect(r.stderr).toContain("diagnosing now");
      expect(r.stderr).toContain(
        "no issue filed (parked for a person). the local gate ran no tests",
      );
      expectSpawnExit({ ...r, stdout: null }, 8);
    },
    DIAGNOSING_DRIVE_TIMEOUT,
  );

  it(
    "hands back the park of a valid receipt when the diagnosing pass exits nonzero",
    async () => {
      // The pass exits 0 but changes nothing, so the drive re-gates onto the
      // identical red verdict. Budget 1 grants one ordinary repair before diagnosis.
      const record = join(
        mkdtempSync(join(tmpdir(), "diagnosis-park-")),
        "record.json",
      );
      writeFileSync(
        record,
        parkRecord(
          "File the recurring CI cause as a tracker issue",
          "human-decision",
        ),
      );
      const r = await diagnoseOnRed(
        diagnoseOnly(
          `"${join(SCRIPTS, "drive-state.ts")}" park 999 --key ${FILING_KEY} --kind finding --class human-decision < "${record}" && printf '%s\\n' '{"diagnosis":"the local gate ran no tests","parked":"${FILING_KEY}"}' > "$DRIVE_PR_CI_DIAGNOSIS_REPORT"; exit 3`,
        ),
      );
      expect(r.stderr).toContain("Running CI-repair pass 1/1");
      expect(r.stderr).toContain("diagnosing now");
      expect(r.stderr).toContain(
        "no issue filed (parked for a person). the local gate ran no tests (pass exit 3; no replacement head pushed)",
      );
      expectSpawnExit({ ...r, stdout: null }, 8);
    },
    DIAGNOSING_DRIVE_TIMEOUT,
  );

  it("hands back a diagnosis that names an open rules park older than the reservation", async () => {
    const { dir, stateDir } = writeFixture({ threads: [] });
    await park(stateDir, "ratchet-rule", "finding", "rules");
    // Begin at diagnosis so the ordinary status gate cannot settle the park
    // before the receipt is read. Keep state and the reservation real.
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { mock } from "bun:test";
        import { writeFileSync } from "node:fs";
        const driver = process.env.TEST_DRIVER_LIB;
        const ledger = await import(driver + "/ledger.ts");
        mock.module(driver + "/ledger.ts", () => ({ ...ledger, mirrorNow: async () => 0 }));
        const repair = await import(driver + "/repair.ts");
        mock.module(driver + "/repair.ts", () => ({
          ...repair,
          runRepairPass: async (_agent, _held, _task, _names, _checkpoint, channel) => {
            writeFileSync(channel.diagnosisReport, JSON.stringify({
              diagnosis: "the ratchet needs a decision",
              parked: "ratchet-rule",
            }));
            return {
              dispatched: true,
              code: 0,
              timedOut: false,
              postPassMailboxExit: null,
            };
          },
        }));
        const { diagnoseCi } = await import(driver + "/ci-diagnosis.ts");
        const result = await diagnoseCi({ pr: "999", agent: ["echo"], passModelOverride: true }, process.env.TEST_HEAD, "checks", {});
        process.exit(result);`,
      ],
      {
        cwd: scratchClean.dir,
        env: {
          ...gitCleanEnv(),
          PATH: `${binDir}${delimiter}${process.env.PATH}`,
          DRIVE_PR_FIXTURES: dir,
          DRIVE_PR_STATE_DIR: stateDir,
          TEST_DRIVER_LIB: join(SCRIPTS, "lib", "driver"),
          TEST_HEAD: scratchClean.head,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expectSpawnExit({ stdout, stderr, exitCode }, 8);
    expect(stderr).toContain("the ratchet needs a decision");
  });

  it(
    "re-gates without stopping when the diagnosing pass stands down",
    async () => {
      const r = await diagnoseOnRed(
        diagnoseOnly(
          `if [ ! -e "$DRIVE_PR_STATE_DIR/.stood-down" ]; then : > "$DRIVE_PR_STATE_DIR/.stood-down"; printf '%s\\n' '{"standDown":true}' > "$DRIVE_PR_CI_DIAGNOSIS_REPORT"; else printf '%s\\n' '{"diagnosis":"second try","issue":"#42"}' > "$DRIVE_PR_CI_DIAGNOSIS_REPORT"; fi`,
        ),
      );
      // The stand-down released the head's diagnosis: a second one ran.
      expect(r.stderr.match(/Running diagnosing CI repair/g)?.length).toBe(2);
      expect(r.stderr).not.toContain(
        "a diagnosis and either a tracker issue key",
      );
      expect(r.stderr).toContain("issue #42. second try");
      expectSpawnExit({ ...r, stdout: null }, CI_REPAIR_SPENT_EXIT);
    },
    DIAGNOSING_DRIVE_TIMEOUT,
  );

  it(
    "stops when the diagnosing pass keeps standing down on one head",
    async () => {
      const r = await diagnoseOnRed(
        diagnoseOnly(
          `printf '%s\\n' '{"standDown":true}' > "$DRIVE_PR_CI_DIAGNOSIS_REPORT"`,
        ),
      );
      expect(r.stderr.match(/Running diagnosing CI repair/g)?.length).toBe(2);
      expect(r.stderr).toContain("stood down 2 times on this head");
      expectSpawnExit({ ...r, stdout: null }, CI_REPAIR_SPENT_EXIT);
    },
    DIAGNOSING_DRIVE_TIMEOUT,
  );
});
