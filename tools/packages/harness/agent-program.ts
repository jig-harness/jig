// Scope: the agent program of the end-to-end suite. It stands where an agent
// tool would, writes down how it was started in `log.jsonl` beside itself,
// and then does what `plan.json` beside itself says: it leaves the named files
// in the output directory, prints the named output, and ends, waits for a
// signal, or ignores one.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** What the suite plans: files by relative path, output, an exit code, and how long to stay. */
export interface Plan {
  readonly files?: Readonly<Record<string, string>>;
  /** Files below the working directory to read and write down, by relative path. */
  readonly reads?: readonly string[];
  readonly stdout?: string;
  readonly exitCode?: number;
  /** Stay until a signal ends the program, or until it is killed. */
  readonly stays?: "until signalled" | "until killed";
  /** Leave a process in a session of its own that holds this program's output, with this program's environment or with none. */
  readonly leaves?: "a marked process" | "an unmarked process";
}

const here = process.argv[2] as string;
const args = process.argv.slice(3);
const log = (entry: Record<string, unknown>): void =>
  appendFileSync(join(here, "log.jsonl"), `${JSON.stringify(entry)}\n`);

const isSkill = args.some((arg) => arg.includes("/jig:"));
const input = isSkill ? "" : await Bun.stdin.text();
const outputDir = args[args.indexOf("--add-dir") + 1] ?? "";
log({
  event: "started",
  pid: process.pid,
  cwd: process.cwd(),
  args,
  env: { ...process.env },
  input,
});

const STOP: NodeJS.Signals = "SIGTERM";

/** Stays with a child of its own in its process group, until it is asked to end; or longer, when it ignores that. */
async function stay(ignores: boolean): Promise<void> {
  const alive = setInterval(Boolean, 1_000);
  const child = Bun.spawn([
    process.execPath,
    "-e",
    "setInterval(Boolean, 1000)",
  ]);
  child.unref();
  await new Promise<void>((end) => {
    process.on(STOP, () => {
      log({ event: "asked to end" });
      // Said again and again, so that a reader who is gone is noticed.
      if (ignores) setInterval(() => console.error("still here"), 20);
      else end();
    });
    log({ event: "staying", child: child.pid });
  });
  clearInterval(alive);
}

/** Starts a process outside this program's group, which ends by itself only after half a minute. */
function leave(env: NodeJS.ProcessEnv): void {
  const left = spawn("/bin/sleep", ["30"], {
    detached: true,
    env,
    stdio: ["ignore", "inherit", "inherit"],
  });
  left.unref();
  log({ event: "left", pid: left.pid });
}

const plan: Plan = await Bun.file(join(here, "plan.json")).json();
for (const name of plan.reads ?? []) {
  try {
    log({ event: "read", file: name, text: readFileSync(name, "utf8") });
  } catch (error) {
    log({ event: "unreadable", file: name, error: String(error) });
  }
}
for (const [name, body] of Object.entries(plan.files ?? {})) {
  mkdirSync(dirname(join(outputDir, name)), { recursive: true });
  writeFileSync(join(outputDir, name), body);
}
if (plan.leaves !== undefined)
  leave(plan.leaves === "a marked process" ? process.env : {});
if (plan.stays !== undefined) await stay(plan.stays === "until killed");
process.stdout.write(plan.stdout ?? "");
process.exitCode = plan.exitCode ?? 0;
