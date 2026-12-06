/**
 * drive-pr suite: `recordUnheldCiRepair` (`ci-attempt-record.ts`) — the
 * ledger event for a landed unheld repair push. A state store that refuses
 * to record it surfaces as `false`: the push the event describes already
 * landed, so a caller that swallowed the refusal would leave the ledger
 * without the repair record the pull request says it keeps. The success
 * path is held end-to-end by the finish-round fixtures
 * (`ci-hold-skipped-newest.test.ts` asserting the recorded `ciActions`).
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  gitCleanEnv,
  makeScratchRepo,
  SCRIPTS,
  tmpRoot,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";

useDrivePrSuite();

let sequence = 0;

/**
 * Run `recordUnheldCiRepair` in a subprocess for the given hold outcome,
 * with `stateEnv` added to the environment, and read back its boolean: the
 * event landed (`true`), was refused by the state store (`false`), or —
 * for an outcome that is not an unheld repair — was never owed.
 */
async function unheldRepairRecorded(
  ciHoldOutcome: string,
  stateEnv: Record<string, string | undefined>,
): Promise<{ recorded: boolean; stderr: string }> {
  const probeDir = join(tmpRoot, `ci-attempt-record-${++sequence}`);
  mkdirSync(probeDir, { recursive: true });
  const script = join(probeDir, "probe.ts");
  writeFileSync(
    script,
    [
      `import { recordUnheldCiRepair } from ${JSON.stringify(join(SCRIPTS, "lib", "driver", "ci-attempt-record.ts"))};`,
      "console.log(String(await recordUnheldCiRepair('999', {",
      `  ciHoldOutcome: ${JSON.stringify(ciHoldOutcome)},`,
      `  head: ${JSON.stringify("a".repeat(40))},`,
      "} as never)));",
    ].join("\n"),
  );
  const r = Bun.spawnSync([process.execPath, script], {
    cwd: makeScratchRepo(`ci-attempt-record-tree-${++sequence}`).dir,
    env: { ...gitCleanEnv(), ...stateEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(r, 0);
  return {
    recorded: r.stdout.toString().trim() === "true",
    stderr: r.stderr.toString(),
  };
}

describe("recording a landed unheld repair", () => {
  it("surfaces a state store that refuses the event, with the failure it printed", async () => {
    // The state directory is a FILE: every store the command opens fails on
    // it, which is the state-store failure whose propagation is the contract.
    const stateAsFile = join(
      tmpRoot,
      `ci-attempt-record-refused-${++sequence}`,
    );
    writeFileSync(stateAsFile, "not a directory");
    const out = await unheldRepairRecorded("required-check-failed", {
      DRIVE_PR_STATE_DIR: stateAsFile,
    });
    expect(out.recorded).toBe(false);
    expect(out.stderr).toContain(
      "Could not record the CI repair in the ledger",
    );
  });

  it("records the event against a state store that answers", async () => {
    const stateDir = join(tmpRoot, `ci-attempt-record-ok-${++sequence}`);
    mkdirSync(stateDir, { recursive: true });
    const out = await unheldRepairRecorded("required-check-failed", {
      DRIVE_PR_STATE_DIR: stateDir,
      DRIVE_PR_HANDOFF_DIR: join(stateDir, "handoff"),
      JIG__dispatch__person: "maintainer",
    });
    expect(out.recorded).toBe(true);
  });

  it("owes no event for a push the hold did not refuse", async () => {
    const out = await unheldRepairRecorded("added", {
      DRIVE_PR_STATE_DIR: join(tmpRoot, `ci-attempt-record-held-${++sequence}`),
    });
    expect(out.recorded).toBe(true);
  });
});
