/**
 * How the act route (`dashboard-acts.ts`) runs `jig send` and reads what it
 * printed. It runs with no shell: Bun, the trusted startup the scheduled
 * jobs use (`--no-env-file`, `gc/bunfig.toml`), this plugin's own `jig.ts`,
 * then the words. Its environment is the reader's without the line's
 * variables (`JIG_LAUNCH` above all, so a person's verbs are not refused as
 * a launched session's) and with `JIG_SEND_VIA=hub`, which marks the answer
 * record it writes. Past its deadline it is killed.
 */
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { VIA_VARIABLE } from "../../send/lib/via.ts";
import { LINE_VARIABLE } from "./wake-tick.ts";

const PLUGIN = resolve(import.meta.dir, "..", "..");
const BUNFIG = join(PLUGIN, "gc", "bunfig.toml");
/** This plugin's own `jig.ts`, the one the route runs as `jig send`. */
export const JIG = join(PLUGIN, "jig.ts");

/** How long `jig send` may run before it is killed. */
export const SEND_DEADLINE_MS = 120_000;

/** What one run of `jig send` printed and how it exited. */
export interface SendRun {
  exit: number;
  stdout: string;
  stderr: string;
}

/** Run `argv` with `env`, killed past `deadlineMs`. */
export type ActRunner = (
  argv: readonly string[],
  env: Record<string, string>,
  deadlineMs: number,
) => Promise<
  Outcome<SendRun, "act-unstarted" | "act-timed-out" | "plan-changed">
>;

/** `jig send`'s words as the route passes them: the address, the verb, its arguments. */
export interface SendWords {
  address: string;
  verb: string;
  args: string[];
}

/** `jig send` with no shell: Bun, the trusted startup, `jig.ts`, then the words. */
export function sendArgv(
  entry: string,
  words: SendWords,
  dryRun: boolean,
): string[] {
  return [
    process.execPath,
    "--no-env-file",
    `--config=${BUNFIG}`,
    entry,
    "send",
    ...(dryRun ? ["--dry-run"] : []),
    words.address,
    words.verb,
    ...words.args,
  ];
}

/** `base` without the line's variables, with the hub's mark. */
export function sendEnvironment(
  base: Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base))
    if (value !== undefined && !LINE_VARIABLE.test(name)) env[name] = value;
  env[VIA_VARIABLE] = "hub";
  return env;
}

/** The process groups of the sends running now, so the reader's shutdown can stop them. */
const live = new Set<number>();

/**
 * Stop every send running now with its descendants. The reader calls it as
 * it shuts down, so no child goes on with its remote write once the timer
 * and the target lock that supervised it are gone. A reader killed without
 * running its shutdown cannot; its child ends at its own end or the host's.
 */
export function stopActChildren(): void {
  for (const pid of live)
    attempt("kill-failed", "", () => process.kill(-pid, "SIGKILL"));
  live.clear();
}

/** Run `jig send` as a child, killed past its deadline. */
export const spawnSend: ActRunner = async (argv, env, deadlineMs) => {
  const started = attempt(
    "act-unstarted",
    "jig send could not be started",
    () =>
      Bun.spawn([...argv], {
        env,
        stdin: "ignore",
        detached: true,
        stdout: "pipe",
        stderr: "pipe",
      }),
  );
  if (!started.ok) return started;
  const child = started.value;
  live.add(child.pid);
  let stop: () => void = () => undefined;
  const timeout = new Promise<"timeout">((done) => {
    stop = () => done("timeout");
  });
  const timer = setTimeout(() => {
    // The child leads its own process group, so its descendants (a forge
    // client) are stopped with it; the pipes are not waited for.
    attempt("kill-failed", "", () => process.kill(-child.pid, "SIGKILL"));
    child.kill("SIGKILL");
    stop();
  }, deadlineMs);
  try {
    const finished = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const result = await Promise.race([finished, timeout]);
    if (result === "timeout") {
      finished.catch(() => undefined);
      return failed(
        "act-timed-out",
        `jig send did not finish within ${deadlineMs / 1000} s and was stopped with its descendants; the remote effect is unknown, so check the target before acting again`,
      );
    }
    const [stdout, stderr, exit] = result;
    return ok({ exit, stdout, stderr });
  } finally {
    clearTimeout(timer);
    live.delete(child.pid);
  }
};

/** The value of a plan row (`send/lib/plan.ts`'s `renderPlan`): its first line and the lines indented under it. */
export function planRow(text: string, name: string): string | null {
  const head = `  ${name.padEnd(11)}`;
  const lines = text.split("\n");
  const at = lines.findIndex((line) => line.startsWith(head));
  if (at < 0) return null;
  const value = [(lines[at] as string).slice(head.length)];
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith(" ".repeat(13))) break;
    value.push(line.slice(13));
  }
  return value.join("\n");
}

/** The login a plan writes as: its `writes as` row up to the first comma. */
export function writesAsLogin(plan: string): string | null {
  const row = planRow(plan, "writes as") ?? "";
  const login = row.split(",", 1)[0]?.trim();
  return login === undefined || login === "" ? null : login;
}

/** The digest a plan is confirmed against. */
export function planDigest(plan: string): string {
  return `sha256:${createHash("sha256").update(plan).digest("hex")}`;
}
