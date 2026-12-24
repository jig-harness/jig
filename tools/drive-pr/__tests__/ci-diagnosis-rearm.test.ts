/**
 * `diagnosedHeadStop` on a re-arm: a head whose recorded diagnosis handed it
 * to a person through a park gets one more repair once an answer has removed
 * that park, and stops again with `CI_REPAIR_SPENT` while the park is held.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";

import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { diagnosedHeadStop } from "../../../packages/harness/src/skills/drive-pr/lib/driver/ci-diagnosis.ts";
import { driverRuntime } from "../../../packages/harness/src/skills/drive-pr/lib/driver/runtime.ts";
import {
  CI_REPAIR_SPENT_EXIT,
  MAILBOX_STOPPED_EXIT,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import {
  diagnosisPrefix,
  diagnosisSkippedPrefix,
  diagnosisStartedPrefix,
  parkTag,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ci-actions.ts";
import { HUMAN_DECISION_CLASS } from "../../../packages/harness/src/skills/drive-pr/lib/state/rulings.ts";
import {
  type DriveState,
  freshState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import type { ProbeStop } from "../../../packages/harness/src/skills/drive-pr/lib/status/probe-stop.ts";
import { DRIVE_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/status/terminal-states.ts";

const HEAD = "b".repeat(40);
const FILING = "ci-diagnosis-filing";
const DIAGNOSIS = `${parkTag(FILING)}no issue filed (parked for a person). The local gate ran no tests.`;

const park = {
  key: FILING,
  kind: "finding" as const,
  reason: "File the recurring CI cause as a tracker issue",
  round: 1,
  at: "2026-11-20T10:05:00.000Z",
  class: HUMAN_DECISION_CLASS,
};

/** A drive state whose recorded diagnosis of HEAD named FILING, holding `parked`. */
function diagnosed(parked: DriveState["parked"]): DriveState {
  return {
    ...freshState(999),
    ciActions: [
      {
        at: "2026-11-20T10:06:00.000Z",
        round: 1,
        action: "repair",
        detail: `${diagnosisPrefix(HEAD)}${DIAGNOSIS}`,
      },
    ],
    parked,
  };
}

/** The stop on HEAD for `state`, with every outcome it records. */
async function stopFor(state: DriveState) {
  const recorded: string[] = [];
  const stop = await diagnosedHeadStop(
    { pr: "999" },
    HEAD,
    async () => state,
    async (_pr, _head, detail) => {
      recorded.push(detail);
      return true;
    },
  );
  return { stop, recorded };
}

describe("diagnosedHeadStop after the diagnosis park", () => {
  it("admits a retry after a provider wall released the reservation", async () => {
    const state = {
      ...freshState(999),
      ciActions: [
        {
          at: "2026-11-20T10:06:00.000Z",
          round: 1,
          action: "repair" as const,
          detail: `${diagnosisSkippedPrefix(HEAD)}the diagnosing pass stopped at a provider credit wall`,
        },
      ],
    };
    expect((await stopFor(state)).stop).toBeNull();
  });

  it("admits a repair once an answer has removed the park", async () => {
    const { stop, recorded } = await stopFor(diagnosed([]));
    expect(stop).toBeNull();
    expect(recorded).toEqual([]);
  });

  it("stops with CI_REPAIR_SPENT while the park is still held", async () => {
    const { stop, recorded } = await stopFor(diagnosed([park]));
    expect(stop).toBe(CI_REPAIR_SPENT_EXIT);
    expect(recorded).toEqual([DIAGNOSIS]);
  });

  it("admits the repair past an unrelated park, and stops on the diagnosis's own", async () => {
    // Only the diagnosis's own park admits the repair: an unrelated park left
    // after an answer removed the diagnosis's park does not stop it.
    const other = { ...park, key: "another-decision" };
    expect((await stopFor(diagnosed([other]))).stop).toBeNull();
    expect((await stopFor(diagnosed([other, park]))).stop).toBe(
      CI_REPAIR_SPENT_EXIT,
    );
  });
});

describe("failed CI diagnosis outcome writes are not retry-safe", () => {
  afterEach(() => {
    driverRuntime.stopProbe = null;
  });

  it("stops without retrySafe when diagnosedHeadStop cannot record its outcome", async () => {
    const started: DriveState = {
      ...freshState(999),
      ciActions: [
        {
          at: "2026-11-20T10:06:00.000Z",
          round: 1,
          action: "repair",
          detail: `${diagnosisStartedPrefix(HEAD)}CI-repair budget spent for checks`,
        },
      ],
    };
    const currentStopProbe = (): ProbeStop | null => driverRuntime.stopProbe;
    for (const state of [started, diagnosed([park])]) {
      driverRuntime.stopProbe = null;
      const stop = await diagnosedHeadStop(
        { pr: "999" },
        HEAD,
        async () => state,
        async () => false,
      );
      expect(stop).toBe(DRIVE_EXIT.INDETERMINATE);
      const probe = currentStopProbe();
      expect(probe).toMatchObject({
        code: DRIVE_EXIT.INDETERMINATE,
        state: "FINAL_CI_FAILURE",
        failure: "tool",
      });
      expect(probe?.retrySafe).toBeUndefined();
    }
  });

  it("stops without retrySafe when diagnoseCi cannot overwrite the started reservation", async () => {
    const driverDir = join(
      import.meta.dir,
      "../../../packages/harness/src/skills/drive-pr/lib/driver",
    );
    const libDir = join(
      import.meta.dir,
      "../../../packages/harness/src/skills/drive-pr/lib",
    );
    const script = `
      import { mock } from "bun:test";
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";

      const driver = process.env.TEST_DRIVER_DIR;
      const lib = process.env.TEST_LIB_DIR;
      const HEAD = "${HEAD}";
      const NEXT_HEAD = "${"c".repeat(40)}";

      let attemptWrites = 0;
      let scenario = "";
      let prHead = HEAD;

      const ciAttemptPath = join(driver, "ci-attempt-record.ts");
      const ciAttempt = await import(ciAttemptPath);
      mock.module(ciAttemptPath, () => ({
        ...ciAttempt,
        recordCiAttempt: async () => ++attemptWrites === 1,
      }));
      const ledgerPath = join(driver, "ledger.ts");
      const ledger = await import(ledgerPath);
      mock.module(ledgerPath, () => ({
        ...ledger,
        mirrorNow: async () => 0,
      }));
      const rearmPath = join(driver, "rearm.ts");
      const rearm = await import(rearmPath);
      mock.module(rearmPath, () => ({
        ...rearm,
        readDriveState: async () => ({
          pr: 999,
          ciActions: [],
          parked: [{ key: "ci-diagnosis-filing", kind: "finding", reason: "file it", round: 1, at: "2026-11-20T10:05:00.000Z", class: "human-decision" }],
        }),
      }));
      const ciHoldStatePath = join(lib, "ci-hold-state.ts");
      const ciHoldState = await import(ciHoldStatePath);
      mock.module(ciHoldStatePath, () => ({
        ...ciHoldState,
        readPrSnapshot: async () => ({
          ok: true,
          value: { state: "OPEN", head: prHead, held: false },
        }),
      }));
      const standDownReadPath = join(driver, "stand-down-read.ts");
      const standDownRead = await import(standDownReadPath);
      mock.module(standDownReadPath, () => ({
        ...standDownRead,
        readStandDown: async () =>
          scenario === "stand-down-review"
            ? { state: "ROUND_READY", reviewWork: true, threads: ["PRRT_1"] }
            : { state: "CONVERGED", reviewWork: false, threads: [] },
      }));
      const repairPath = join(driver, "repair.ts");
      const repair = await import(repairPath);
      mock.module(repairPath, () => ({
        ...repair,
        runRepairPass: async (_a, _h, _t, _n, _c, channel) => {
          if (scenario === "not-dispatched")
            return { dispatched: false, resumed: true, code: 0, postPassMailboxExit: null };
          if (scenario === "refused") {
            writeFileSync(channel.diagnosisReport, JSON.stringify({ diagnosis: "bad", issue: "not-a-key" }));
            return { dispatched: true, code: 0, postPassMailboxExit: null };
          }
          if (scenario === "parked-nonzero") {
            writeFileSync(channel.diagnosisReport, JSON.stringify({ diagnosis: "parked", parked: "ci-diagnosis-filing" }));
            return { dispatched: true, code: 3, postPassMailboxExit: null };
          }
          if (scenario === "stand-down-review" || scenario === "stand-down-disagree") {
            writeFileSync(channel.diagnosisReport, JSON.stringify({ standDown: true, threads: ["PRRT_1"] }));
            return { dispatched: true, code: 0, postPassMailboxExit: null };
          }
          if (scenario === "stale-head") {
            prHead = NEXT_HEAD;
            writeFileSync(channel.diagnosisReport, JSON.stringify({ staleHead: true }));
            return { dispatched: true, code: 0, postPassMailboxExit: null };
          }
          if (scenario === "no-push") {
            writeFileSync(channel.diagnosisReport, JSON.stringify({ diagnosis: "root cause", issue: "#42" }));
            return { dispatched: true, code: 0, postPassMailboxExit: null };
          }
          if (scenario === "pushed") {
            prHead = HEAD;
            writeFileSync(channel.diagnosisReport, JSON.stringify({ diagnosis: "root cause", issue: "#42", pushedHead: NEXT_HEAD }));
            return { dispatched: true, code: 0, postPassMailboxExit: null };
          }
          if (scenario === "mailbox-with-receipt") {
            writeFileSync(channel.diagnosisReport, JSON.stringify({ diagnosis: "root cause", issue: "#42" }));
            return { dispatched: true, code: 1, postPassMailboxExit: ${MAILBOX_STOPPED_EXIT}, providerWall: { window: "too-costly" } };
          }
          throw new Error("unknown scenario " + scenario);
        },
      }));

      const { diagnoseCi } = await import(join(driver, "ci-diagnosis.ts"));
      const { driverRuntime } = await import(join(driver, "runtime.ts"));

      const cases = [
        "not-dispatched",
        "refused",
        "parked-nonzero",
        "stand-down-review",
        "stand-down-disagree",
        "stale-head",
        "no-push",
        "pushed",
        "mailbox-with-receipt",
      ];
      const results = [];
      for (const name of cases) {
        scenario = name;
        attemptWrites = 0;
        prHead = HEAD;
        driverRuntime.stopProbe = null;
        const exit = await diagnoseCi(
          { pr: "999", agent: ["echo"], passModelOverride: true },
          HEAD,
          "checks",
          {},
        );
        results.push({
          name,
          exit,
          failure: driverRuntime.stopProbe?.failure ?? null,
          retrySafe: driverRuntime.stopProbe?.retrySafe ?? null,
        });
      }
      console.log(JSON.stringify(results));
    `;
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
      env: {
        ...process.env,
        TEST_DRIVER_DIR: driverDir,
        TEST_LIB_DIR: libDir,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expectSpawnExit({ stdout, stderr, exitCode }, 0);
    const results = JSON.parse(stdout) as Array<{
      name: string;
      exit: number;
      failure: string | null;
      retrySafe: boolean | null;
    }>;
    for (const result of results) {
      if (result.name === "mailbox-with-receipt") {
        expect(result).toEqual({
          name: result.name,
          exit: MAILBOX_STOPPED_EXIT,
          failure: null,
          retrySafe: null,
        });
        expect(stderr).toContain("could not save the completed CI diagnosis");
        continue;
      }
      expect(result).toEqual({
        name: result.name,
        exit: DRIVE_EXIT.INDETERMINATE,
        failure: "tool",
        retrySafe: null,
      });
    }
  });
});
