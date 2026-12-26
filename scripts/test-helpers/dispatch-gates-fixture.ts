// Scope: what the tests of dispatched gates share: a scratch workspace with the
// configuration a dispatched run reads, and one of its stages run there within
// the stage budget.
import { expect } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git as runGit } from "../../tools/plugin/artifact.ts";
import {
  commitAll,
  copyWorkspace,
} from "../../tools/packages/scratch-workspace.ts";

export const repoRoot = join(import.meta.dirname, "..", "..");
export const LAUNCH = {
  JIG_LAUNCH: "20261218T000000Z-deadbeef",
  JIG_HOME: process.env.JIG_HOME,
};
export const DISPATCHED_DRIVE = {
  JIG_LAUNCH: "drive-pr 3355 driver 2",
  JIG_DISPATCHED_FROM: LAUNCH.JIG_LAUNCH,
  JIG_HOME: process.env.JIG_HOME,
};
// A stage ends rather than waits: 120 s of wall clock. Its CPU time, which a
// loaded or throttled host does not raise, stays under 60 s, several times the
// heaviest stage's. #3545's 5 s developer target: JIG_STAGE_BUDGET_MS=5000
// (whole ms, 1 to 120000). A stage test's limit, 150 s, adds 30 s for git work.
const STAGE_BUDGET = process.env.JIG_STAGE_BUDGET_MS ?? "120000";
export const STAGE_BUDGET_MS = Number(STAGE_BUDGET);
const STAGE_CPU_BUDGET_MS = 60_000;

/** This process's environment as outside a gate run, which holds the lock. */
export function cleanLockEnv(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(CI|RESOURCE_LOCK_BYPASS|LOCK_[A-Z_]+)$/.test(k))
      continue;
    out[k] = v;
  }
  return out;
}

/** Makes the scratch directory, which `register` hears of before it is filled. */
export function dispatchWorkspace(register: (scratch: string) => void): string {
  const scratch = realpathSync.native(
    mkdtempSync(join(tmpdir(), "jig-dispatch-ws-")),
  );
  register(scratch);
  const ws = join(scratch, "ws");
  mkdirSync(ws);
  copyWorkspace(repoRoot, ws);
  // Add the configuration and ratchet wiring a dispatched run reads.
  cpSync(join(repoRoot, ".config/jig.yaml"), join(ws, ".config/jig.yaml"));
  cpSync(join(repoRoot, ".fallowrc.jsonc"), join(ws, ".fallowrc.jsonc"));
  mkdirSync(join(ws, "tools/quality"), { recursive: true });
  cpSync(
    join(repoRoot, "tools/quality/ratchet.jsonc"),
    join(ws, "tools/quality/ratchet.jsonc"),
  );
  mkdirSync(join(ws, "scripts"), { recursive: true });
  for (const script of ["audit.ts", "generate-protocol.ts"])
    cpSync(join(repoRoot, "scripts", script), join(ws, "scripts", script));
  symlinkSync(join(repoRoot, "modules"), join(ws, "modules"), "dir");
  writeFileSync(
    join(ws, ".git/info/exclude"),
    `${readFileSync(join(ws, ".git/info/exclude"), "utf8")}/modules\n`,
  );
  commitAll(ws, "add dispatched gate config");
  runGit(ws, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return ws;
}

export function resetToMain(ws: string, branchName: string): void {
  runGit(ws, ["checkout", "-q", "-f", "main"]);
  runGit(ws, ["clean", "-fdq"]);
  runGit(ws, ["checkout", "-q", "-B", branchName]);
}

/** Runs a stage, which has to end within the budget however it ends. */
export function runStageCaptured(
  ws: string,
  stage: {
    command: string[];
    env?: Record<string, string | undefined>;
  },
  stageEnv?: Record<string, string | undefined>,
) {
  expect(STAGE_BUDGET).toMatch(/^[1-9][0-9]*$/);
  expect(STAGE_BUDGET_MS).toBeLessThanOrEqual(120_000);
  const t0 = performance.now();
  const spawn = Bun.spawnSync([process.execPath, ...stage.command], {
    cwd: ws,
    env: stageEnv ?? stage.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: STAGE_BUDGET_MS,
  });
  const elapsedMs = performance.now() - t0;
  const cpuMs = Number(spawn.resourceUsage.cpuTime.total) / 1_000;
  const text = `${spawn.stdout.toString()}${spawn.stderr.toString()}`;
  if (elapsedMs >= STAGE_BUDGET_MS || cpuMs >= STAGE_CPU_BUDGET_MS)
    console.error(stage.command, { elapsedMs, cpuMs }, text);
  expect(elapsedMs).toBeLessThan(STAGE_BUDGET_MS);
  expect(cpuMs).toBeLessThan(STAGE_CPU_BUDGET_MS);
  return { spawn, text };
}
