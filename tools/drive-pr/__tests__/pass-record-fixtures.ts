/**
 * drive-pr suite: a real driver held at one exact step of a pass, for the
 * tests that kill it there (`drive-pr-pass-record*.test.ts`).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pidAlive } from "../../../plugin/shared/drive/proc.ts";
import { spawnDriveIn } from "./drive-loop-harness.ts";

/** Where in a pass the driver is held, in the order a pass reaches them. */
export const PASS_STEPS = [
  "before the record",
  "between record and start",
  "between start and the group's number",
  "in the pass",
  "while it ends",
] as const;
export type PassStep = (typeof PASS_STEPS)[number];

/** One agent as it wrote itself down: its pid, and the earlier ones alive beside it. */
export interface AgentRun {
  pid: number;
  beside: number[];
}

/** The agents and helpers that ran in `dir`, by what each wrote about itself. */
export function agentRuns(dir: string): AgentRun[] {
  const log = join(dir, "agents.jsonl");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as AgentRun);
}

/** The agents and helpers of `dir` that still run. */
export const livingAgents = (dir: string): number[] =>
  agentRuns(dir)
    .map((run) => run.pid)
    .filter((pid) => pidAlive(pid, ""));

/**
 * A pass command that writes itself down beside the earlier ones that still
 * live, then works until `dir/release` exists (2 s beside a living one, which
 * no driver may allow). With `helper`, it leaves a
 * marked child in a session of its own and ends at once.
 */
export function agentCommand(dir: string, helper = false): string[] {
  const script = join(dir, "agent-999.ts");
  const text = [
    'import { spawn } from "node:child_process";',
    'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
    `const dir = ${JSON.stringify(dir)};`,
    "const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };",
    'const log = dir + "/agents.jsonl";',
    'const seen = existsSync(log) ? readFileSync(log, "utf8").split("\\n").filter(Boolean).map((l) => JSON.parse(l).pid) : [];',
    "const beside = seen.filter(alive);",
    'appendFileSync(log, JSON.stringify({ pid: process.pid, beside }) + "\\n");',
    `if (${helper} && process.argv[2] !== "helper") {`,
    '  spawn(process.execPath, [import.meta.path, "helper"], { detached: true, stdio: "ignore" }).unref();',
    '  while (readFileSync(log, "utf8").trim().split("\\n").length < seen.length + 2) await Bun.sleep(10);',
    "  process.exit(0);",
    "}",
    "const until = Date.now() + (beside.length > 0 ? 2_000 : 60_000);",
    'while (!existsSync(dir + "/release") && Date.now() < until) await Bun.sleep(20);',
  ];
  writeFileSync(script, text.join("\n"));
  return [process.execPath, script];
}

/** What the driver finds broken: its storage before or after the start, or a lock replaced by another driver's. */
export type PassBreak = "record" | "group" | "lock";

/**
 * A preload for `drive.ts`. `JIG_HOLD_AT` holds it for good at that step, once
 * it wrote `JIG_HOLD_READY`; `JIG_BREAK` names a `PassBreak`; `JIG_AS_MAC`
 * makes it take the host for a Mac, whose `/proc` it cannot read.
 */
export function writeDriverHook(dir: string): string {
  const hook = join(dir, "hold-hook.ts");
  const text = [
    'import { ChildProcess } from "node:child_process";',
    'import { existsSync, mkdirSync, writeFileSync } from "node:fs";',
    'import { Database } from "bun:sqlite";',
    'if (process.argv.some((a) => a.endsWith("/drive.ts"))) {',
    "  const at = process.env.JIG_HOLD_AT;",
    "  const broken = process.env.JIG_BREAK;",
    "  let started = false;",
    '  if (process.env.JIG_AS_MAC) Object.defineProperty(process, "platform", { value: "darwin" });',
    "  const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);",
    '  const hold = () => { writeFileSync(process.env.JIG_HOLD_READY ?? "", ""); for (;;) nap(); };',
    "  const spawn = ChildProcess.prototype.spawn;",
    "  ChildProcess.prototype.spawn = function (options) {",
    '    const pass = (options?.args ?? []).some((a) => String(a).endsWith("agent-999.ts"));',
    "    if (!pass) return spawn.call(this, options);",
    '    if (at === "before the record" || at === "between record and start") hold();',
    '    if (at === "while it ends") this.once("exit", hold);',
    "    const result = spawn.call(this, options);",
    "    started = true;",
    `    if (at === "between start and the group's number") {`,
    '      while (!existsSync(process.env.JIG_HOLD_AGENTS ?? "")) nap();',
    "      hold();",
    "    }",
    "    return result;",
    "  };",
    "  const run = Database.prototype.run;",
    "  Database.prototype.run = function (sql, ...rest) {",
    '    if (at === "before the record" && String(sql).includes("SET detail = ?") && JSON.stringify(rest).includes("pendingPass")) hold();',
    '    if (String(sql).includes("SET detail = ?") && JSON.stringify(rest).includes("pendingPass") && (broken === "record" || (broken === "group" && started))) {',
    // After the start the fallback file of this lock cannot be written either.
    '      if (started) mkdirSync(process.env.DRIVE_PR_STATE_DIR + "/pending-pass-" + rest[0].at(-1) + ".json." + process.pid + ".tmp", { recursive: true });',
    '      throw new Error("the storage is full");',
    "    }",
    "    return run.call(this, sql, ...rest);",
    "  };",
    "  const query = Database.prototype.query;",
    "  let stolen = false;",
    "  Database.prototype.query = function (sql) {",
    '    if (broken === "lock" && !stolen && String(new Error().stack).includes("rememberPendingPass")) {',
    "      stolen = true;",
    `      run.call(this, "UPDATE locks SET token = 'another' WHERE name = 'pr-drive-999'");`,
    "    }",
    "    return query.call(this, sql);",
    "  };",
    "}",
  ];
  writeFileSync(hook, text.join("\n"));
  return hook;
}

async function until(done: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 45_000;
  while (!done()) {
    if (Date.now() > end) throw new Error(`the driver never reached: ${what}`);
    await Bun.sleep(20);
  }
}

/** Start a driver, wait until it stands at `step`, and SIGKILL it there. */
export async function killDriverAt(
  step: PassStep,
  { dir, stateDir, tree }: { dir: string; stateDir: string; tree: string },
  args: string[],
  env: Record<string, string> = {},
): Promise<void> {
  const ready = join(dir, `held-${Date.now()}`);
  const driver = spawnDriveIn(dir, stateDir, args, tree, {
    preload: writeDriverHook(dir),
    env: {
      ...env,
      JIG_HOLD_AT: step,
      JIG_HOLD_READY: ready,
      JIG_HOLD_AGENTS: join(dir, "agents.jsonl"),
    },
  });
  const before = agentRuns(dir).length;
  try {
    await until(
      () =>
        step === "in the pass"
          ? agentRuns(dir).length > before
          : existsSync(ready),
      step,
    );
  } finally {
    driver.kill("SIGKILL");
    await driver.exited;
  }
}
