/** Service-manager command construction. Job definitions carry no request payload. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../../../shared/proc.ts";
import type { RuntimeReceipt } from "./port.ts";
import { diagnostic, stepFailure } from "./process-diagnostic.ts";
import { processRunDirectory } from "./process-spool.ts";
import { retireScheduledTask } from "./process-task-scheduler.ts";
import { currentMs } from "../../../shared/time.ts";

export function processJobName(id: string): string {
  return `jig-run-${id}`;
}

function xml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** launchd starts the one-shot job when it adopts this definition. */
export function launchdCommand(id: string, argv: string[]): string[] {
  const dir = processRunDirectory(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const plist = join(dir, "run.plist");
  const args = argv.map((arg) => `<string>${xml(arg)}</string>`).join("");
  const output = join(dir, "output.log");
  writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${processJobName(id)}</string>
<key>ProgramArguments</key><array>${args}</array>
<key>StandardErrorPath</key><string>${xml(output)}</string>
<key>RunAtLoad</key><true/>
</dict></plist>
`,
    { mode: 0o600 },
  );
  return ["/bin/launchctl", "bootstrap", `gui/${process.getuid?.()}`, plist];
}

/** launchd's exit status for a service its domain does not hold. */
const LAUNCHD_NO_SUCH_SERVICE = 113;

/**
 * Submit a run to the service manager. A refusal records the manager's own
 * diagnostic beside its exit number, without the run's environment.
 */
export async function submitServiceCommand(
  command: string[],
  id: string,
  timeoutMs: number,
  omit: readonly string[],
): Promise<RuntimeReceipt> {
  const done = await run(command, {
    cwd: import.meta.dir,
    timeoutSec: Math.max(0.001, timeoutMs / 1000),
    stderr: "pipe",
  });
  if (done.timedOut)
    return {
      ok: false,
      lost: true,
      detail: stepFailure(
        "service submission",
        "the process service manager did not answer before its deadline",
      ),
    };
  if (done.code === 0)
    return { ok: true, detail: `started process run ${processJobName(id)}` };
  const said = diagnostic(done.stderr || done.stdout, omit);
  return {
    ok: false,
    lost: true,
    detail: stepFailure(
      "service submission",
      `the process service manager did not confirm the run (exit ${done.code})`,
      said,
    ),
  };
}

/**
 * Remove a completed launchd job. A job launchd no longer holds is already
 * retired: `launchctl print` says so by its exit status, so a reworded
 * diagnostic is not read as a failure. Bootout's wording is consulted only
 * when that check itself cannot answer.
 */
export async function retireLaunchdJob(
  job: string,
  timeoutSec: number,
  launchctl = "/bin/launchctl",
  omit: readonly string[] = [],
): Promise<string | null> {
  const deadline = currentMs() + timeoutSec * 1000;
  const removed = await run([launchctl, "bootout", job], { timeoutSec });
  if (removed.code === 0) return null;
  const remainingMs = deadline - currentMs();
  if (remainingMs <= 0)
    return stepFailure(
      "job retirement",
      "the completed launchd job could not be removed and its absence could not be confirmed before the deadline",
      diagnostic(removed.stderr || removed.stdout, omit),
    );
  const probe = await run([launchctl, "print", job], {
    timeoutSec: Math.max(0.001, remainingMs / 1000),
    stdout: "ignore",
  });
  if (probe.code === LAUNCHD_NO_SUCH_SERVICE && !probe.timedOut) return null;
  const raw = removed.stderr || removed.stdout;
  const said = diagnostic(raw, omit);
  const exit = removed.timedOut ? "no answer" : `exit ${removed.code}`;
  // launchd still holds the job: bootout's own diagnostic is the cause.
  if (probe.code === 0 && !probe.timedOut)
    return stepFailure(
      "job retirement",
      `the completed launchd job could not be removed (${exit})`,
      said,
    );
  // This is a control-flow decision, so inspect launchctl's original line.
  // `said` is redacted for the receipt and can otherwise depend on an
  // unrelated environment value that happens to overlap this diagnostic.
  if (/^could not find service(?: in domain)?$/i.test(raw.trim())) return null;
  const checked = probe.timedOut ? "no answer" : `exit ${probe.code}`;
  return stepFailure(
    "job retirement",
    `the completed launchd job could not be removed (${exit}) nor its absence confirmed (print: ${checked})`,
    diagnostic(`${said} ${probe.stderr}`, omit),
  );
}

export async function retireProcessJob(
  id: string,
  timeoutSec: number,
  omit: readonly string[] = [],
  signal?: AbortSignal,
): Promise<string | null> {
  if (process.platform === "win32") {
    const problem = await retireScheduledTask(
      processJobName(id),
      timeoutSec,
      omit,
      signal,
    );
    if (problem !== null) return problem;
    rmSync(join(processRunDirectory(id), "run.xml"), { force: true });
    return null;
  }
  if (process.platform !== "darwin") return null;
  const job = `gui/${process.getuid?.()}/${processJobName(id)}`;
  const problem = await retireLaunchdJob(
    job,
    timeoutSec,
    "/bin/launchctl",
    omit,
  );
  if (problem !== null) return problem;
  rmSync(join(processRunDirectory(id), "run.plist"), { force: true });
  return null;
}
