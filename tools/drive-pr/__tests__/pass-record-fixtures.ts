/**
 * drive-pr suite: a real driver held at one exact step of a pass, for the
 * tests that kill it there (`drive-pr-pass-record*.test.ts`).
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runDriveIn, spawnDriveIn } from "./drive-loop-harness.ts";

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
    .filter(isRunning);

/** On Linux, whether `pid` can still act: a killed process that nobody has reaped cannot. */
export function isRunning(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 1).trim()[0] !== "Z";
  } catch {
    return false;
  }
}

/**
 * A pass command that writes itself down beside the earlier ones that still
 * live, then works until `dir/release` exists (2 s beside a living one, which
 * no driver may allow). With `helper`, it leaves a
 * marked child in a session of its own and ends at once. A `stubborn` one
 * ignores the first signal, and leaves `dir/worked-on` when nothing ended it.
 */
export function agentCommand(
  dir: string,
  helper = false,
  stubborn = false,
): string[] {
  const script = join(dir, "agent-999.ts");
  const text = [
    'import { spawn } from "node:child_process";',
    'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
    "const dir = import.meta.dir;",
    "const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };",
    'const log = dir + "/agents.jsonl";',
    'const seen = existsSync(log) ? readFileSync(log, "utf8").split("\\n").filter(Boolean).map((l) => JSON.parse(l).pid) : [];',
    "const beside = seen.filter(alive);",
    `if (${stubborn}) process.on("SIGTERM", () => {});`,
    'appendFileSync(log, JSON.stringify({ pid: process.pid, beside }) + "\\n");',
    `if (${helper} && process.argv[2] !== "helper") {`,
    '  spawn(process.execPath, [import.meta.path, "helper"], { detached: true, stdio: "ignore" }).unref();',
    '  while (readFileSync(log, "utf8").trim().split("\\n").length < seen.length + 2) await Bun.sleep(10);',
    "  process.exit(0);",
    "}",
    `const until = Date.now() + (beside.length > 0 ? 2_000 : ${stubborn ? 25_000 : 60_000});`,
    'while (!existsSync(dir + "/release") && Date.now() < until) await Bun.sleep(20);',
    `if (${stubborn} && !existsSync(dir + "/release")) appendFileSync(dir + "/worked-on", "");`,
  ];
  writeFileSync(script, text.join("\n"));
  return [process.execPath, script];
}

/** What the driver finds broken: its storage before or after the start, or a lock replaced by another driver's. */
export type PassBreak = "record" | "group" | "lock";

/** What the storage does from the moment a lock is lost right after the start. */
export const STORAGE_THEN = ["writable", "read-only", "full"] as const;

/**
 * A preload for `drive.ts`. `JIG_HOLD_AT` holds it for good at that step, once
 * it wrote `JIG_HOLD_READY`; `JIG_BREAK` names a `PassBreak`; `JIG_LOSE` names
 * the lock another driver takes once the agent runs and before its group is
 * recorded, and `JIG_THEN` the `STORAGE_THEN` from then on: the release of a
 * lock beside a living agent then leaves `released-early`. `JIG_AGENTS` is how
 * many agents and helpers must run by then. `JIG_AS_MAC` makes it take the host for a Mac, whose `/proc` it cannot read.
 */
export function writeDriverHook(dir: string): string {
  const hook = join(dir, "hold-hook.ts");
  const text = [
    'import { ChildProcess } from "node:child_process";',
    'import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";',
    'import { Database } from "bun:sqlite";',
    'if (process.argv.some((a) => a.endsWith("/drive.ts"))) {',
    '  const agents = import.meta.dir + "/agents.jsonl";',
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
    "    if (process.env.JIG_LOSE) {",
    '      const ran = () => existsSync(agents) ? readFileSync(agents, "utf8").split("\\n").length - 1 : 0;',
    "      while (ran() < Number(process.env.JIG_AGENTS ?? 1)) nap();",
    `      run.call(locks, "UPDATE locks SET token = 'another' WHERE name GLOB ?", [process.env.JIG_LOSE]);`,
    '      if (process.env.JIG_THEN === "read-only") run.call(locks, "PRAGMA query_only = 1");',
    '      full = process.env.JIG_THEN === "full";',
    "    }",
    `    if (at === "between start and the group's number") {`,
    '      while (!existsSync(process.env.JIG_HOLD_AGENTS ?? "")) nap();',
    "      hold();",
    "    }",
    "    return result;",
    "  };",
    "  let locks, full = false;",
    `  const living = () => readFileSync(agents, "utf8").trim().split("\\n").some((l) => { try { return !readFileSync("/proc/" + JSON.parse(l).pid + "/stat", "utf8").split(") ").at(-1).startsWith("Z"); } catch { return false; } });`,
    "  const run = Database.prototype.run;",
    "  Database.prototype.run = function (sql, ...rest) {",
    '    if (String(sql).includes("SET detail = ?")) locks = this;',
    `    if (process.env.JIG_LOSE && String(sql).startsWith("DELETE FROM locks") && String(rest[0]?.[1]).startsWith("pr-drive-") && living()) writeFileSync(import.meta.dir + "/released-early", "");`,
    '    if (full && /^\\s*(UPDATE|INSERT|DELETE)/.test(String(sql))) throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });',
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

/** Whether the system refuses this user what process `pid` was started with. */
function isHidden(pid: string): boolean {
  try {
    readFileSync(`/proc/${pid}/environ`);
    return false;
  } catch (error) {
    return ["EACCES", "EPERM"].includes(
      (error as NodeJS.ErrnoException).code ?? "",
    );
  }
}

/** A process of this user that hides its environment, as one in a container does. */
export async function startHidden(): Promise<Bun.Subprocess> {
  const text = [
    'import { dlopen } from "bun:ffi";',
    'const args = ["int", "u64", "u64", "u64", "u64"];',
    'const libc = dlopen("libc.so.6", { prctl: { args, returns: "int" } });',
    "libc.symbols.prctl(4, 0, 0, 0, 0);", // PR_SET_DUMPABLE
    'console.log("hidden");',
    "await Bun.sleep(60_000);",
  ];
  const hidden = Bun.spawn([process.execPath, "-e", text.join("\n")], {
    stdout: "pipe",
  });
  await hidden.stdout.getReader().read();
  return hidden;
}

/** The processes a start refused over, when hiding from it is all that speaks against them. */
function refusedOverHidden(dir: string, stderr: string): string[] {
  const why = /pass processes could not be inspected: (.*)/.exec(stderr)?.[1];
  const named = [...(why ?? "").matchAll(/pid (\d+) \(/g)].map(
    ([, pid = ""]) => pid,
  );
  const refused = why?.match(/environ read failed \(E(ACCES|PERM)\)/g) ?? [];
  const agents = agentRuns(dir).map((run) => String(run.pid));
  return refused.length === named.length &&
    !named.some((pid) => agents.includes(pid))
    ? named
    : [];
}

/**
 * The next start after a kill. It rightly refuses over a process of this user
 * that began since and that it cannot read, and another program's container
 * beside this test is one. Only then it starts once more, as a person does
 * when that program has ended: with the same processes but the hidden ones.
 */
export async function startAgain(
  { dir, stateDir, tree }: { dir: string; stateDir: string; tree: string },
  args: string[],
): ReturnType<typeof runDriveIn> {
  const first = await runDriveIn(dir, stateDir, args, tree);
  if (refusedOverHidden(dir, first.stderr).length === 0) return first;
  const root = mkdtempSync(join(dir, "proc-"));
  for (const name of readdirSync("/proc"))
    if (name === "self" || (/^\d+$/.test(name) && !isHidden(name)))
      symlinkSync(`/proc/${name}`, join(root, name));
  const env = { DRIVE_PR_PROC_ROOT: root };
  return runDriveIn(dir, stateDir, args, tree, { env });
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
