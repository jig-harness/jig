// Acceptance coverage for dispatched gates (#3545, #3366): the changed-file
// ratchet (source-size growth) and the audit fail locally within the stage
// budget, on committed and on uncommitted work.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../lib/test-helpers/windows-skip.ts";
import { commitAll } from "../tools/packages/scratch-workspace.ts";
import {
  cleanLockEnv,
  DISPATCHED_DRIVE,
  dispatchWorkspace,
  resetToMain,
  runStageCaptured,
} from "./test-helpers/dispatch-gates-fixture.ts";
import { gateRun } from "./gates.ts";

const scratchDirs: string[] = [];
afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the scratch workspace links packages and modules as symlinks",
  ),
)("dispatched ratchet and audit checks on a scratch workspace", () => {
  let ws: string;

  function growDisplayPastSourceLimit(): void {
    const displayPath = join(ws, "packages/app/src/display.ts");
    const original = readFileSync(displayPath, "utf8");
    const padding = Array.from({ length: 1005 }, (_, i) => `// line ${i}`);
    writeFileSync(displayPath, `${original}\n${padding.join("\n")}\n`);
  }

  function runChangedOnlyRatchet(
    stageEnv?: Record<string, string | undefined>,
  ) {
    const run = gateRun(false, undefined, ws, DISPATCHED_DRIVE);
    expect(run.dispatch).toBe(true);
    const ratchetStage = run.stages.find(
      (s) => s.name === "bun run quality --changed-only",
    );
    expect(ratchetStage).toBeDefined();
    if (!ratchetStage || !("command" in ratchetStage))
      throw new Error("expected changed-only ratchet command stage");
    return runStageCaptured(ws, ratchetStage, stageEnv);
  }

  beforeAll(
    () => {
      ws = dispatchWorkspace((scratch) => scratchDirs.push(scratch));
    },
    { timeout: 120_000 },
  );

  test("dispatched run fails locally on a source-size breach within the stage budget (#3545, #3366)", async () => {
    resetToMain(ws, "source-size-breach");
    growDisplayPastSourceLimit();
    commitAll(ws, "grow display.ts past the source-size limit");

    const res = runChangedOnlyRatchet();
    expectSpawnExit(res.spawn, 1, "source-size breach");
    expect(res.text).toContain("source-size excess-lines");
    expect(res.text).toContain("packages/app/src/display.ts");
  }, 150_000);

  test("changed-file ratchet catches uncommitted source-size growth", async () => {
    resetToMain(ws, "uncommitted-source-size-breach");
    growDisplayPastSourceLimit();

    const res = runChangedOnlyRatchet(cleanLockEnv());
    expectSpawnExit(res.spawn, 1, "uncommitted source-size breach");
    expect(res.text).toContain("source-size excess-lines");
    expect(res.text).toContain("packages/app/src/display.ts");
  }, 150_000);

  test("dispatched drive round fails locally on an audit finding (#3366)", async () => {
    resetToMain(ws, "audit-finding");
    const displayPath = join(ws, "packages/app/src/display.ts");
    const branches = Array.from(
      { length: 30 },
      (_, i) => `if (value === ${i}) return "${i}";`,
    ).join("\n");
    writeFileSync(
      displayPath,
      `${readFileSync(displayPath, "utf8")}\nexport function complexDisplay(value: number): string {\n${branches}\nreturn "";\n}\n`,
    );
    commitAll(ws, "add a complex display function");

    const run = gateRun(false, undefined, ws, DISPATCHED_DRIVE);
    expect(run.dispatch).toBe(true);
    const auditStage = run.stages.find((s) => s.name === "bun run audit");
    expect(auditStage).toBeDefined();
    if (!auditStage || !("command" in auditStage))
      throw new Error("expected audit command stage");

    const res = runStageCaptured(ws, auditStage);
    expectSpawnExit(res.spawn, 1, "audit finding");
    expect(res.text).toContain("complexDisplay");
  }, 150_000);

  test("audit stage catches an uncommitted audit finding", async () => {
    resetToMain(ws, "uncommitted-audit-finding");
    const displayPath = join(ws, "packages/app/src/display.ts");
    const branches = Array.from(
      { length: 30 },
      (_, i) => `if (value === ${i}) return "${i}";`,
    ).join("\n");
    writeFileSync(
      displayPath,
      `${readFileSync(displayPath, "utf8")}\nexport function complexDisplay(value: number): string {\n${branches}\nreturn "";\n}\n`,
    );

    const run = gateRun(false, undefined, ws, DISPATCHED_DRIVE);
    expect(run.dispatch).toBe(true);
    const auditStage = run.stages.find((s) => s.name === "bun run audit");
    expect(auditStage).toBeDefined();
    if (!auditStage || !("command" in auditStage))
      throw new Error("expected audit command stage");

    const res = runStageCaptured(ws, auditStage, cleanLockEnv());
    expectSpawnExit(res.spawn, 1, "uncommitted audit finding");
    expect(res.text).toContain("complexDisplay");
  }, 150_000);
});
