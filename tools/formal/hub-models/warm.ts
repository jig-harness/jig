import {
  closeSync,
  mkdirSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { currentMs } from "../../../plugin/shared/time.ts";
import { type ChildRun, runRooted } from "../../packages/child.ts";
import { sha256 } from "./catalog-ops.ts";
import { foundCounterexample, outputTail } from "./checks.ts";
import type { HubModelIndex } from "./index-types.ts";

const POLL_MS = 100;
/** How long past a probe's own deadline its lock may stay before it is stale. */
const LOCK_MARGIN_MS = 60_000;

/** The outcome of one evaluator warmup. */
export type WarmOutcome = Outcome<void, "evaluator-warmup">;

const PROBE_MODEL = [
  "module probe {",
  "  var x: int",
  "  action init = x' = 0",
  "  action step = x' = x",
  "  val violated = x == 1",
  "}",
  "",
].join("\n");

/** Quint's configuration directory: ~/.quint unless QUINT_HOME names another. */
function quintConfigDir(env: Record<string, string | undefined>): string {
  return env.QUINT_HOME ?? join(env.HOME ?? homedir(), ".quint");
}

/** The lock one host's runs share while they make Quint install its Rust
    evaluator. */
function lockPath(env: Record<string, string | undefined>): string {
  return join(
    tmpdir(),
    `jig-hub-models-evaluator-${sha256(quintConfigDir(env)).slice(0, 16)}.lock`,
  );
}

function claim(lock: string): boolean {
  try {
    const fd = openSync(lock, "wx");
    try {
      writeFileSync(fd, `${process.pid}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/** Hold the warmup lock while the probe runs, waiting for another holder;
    returns the release, or undefined when the wait ran out. A lock older
    than any probe may run is stale. Only a lock that disappeared between
    the claim and the stat is retried; any other filesystem error fails the
    warmup, and the deadline is checked on every iteration. */
async function takeLock(
  lock: string,
  waitMs: number,
): Promise<(() => void) | undefined> {
  const deadline = currentMs() + waitMs;
  for (;;) {
    if (claim(lock)) return () => rmSync(lock, { force: true });
    if (currentMs() >= deadline) return undefined;
    try {
      if (currentMs() - statSync(lock).mtimeMs > waitMs) {
        rmSync(lock, { force: true });
        continue;
      }
    } catch (error) {
      // Another holder released it between the claim and the stat.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** Why the probe did not end in the expected counterexample, or undefined
    when it did. A successful check reports the violated invariant by name
    only after the Rust evaluator has run, so that line also proves the
    evaluator was installed. */
function probeProblem(run: ChildRun, timeoutMs: number): string | undefined {
  if (run.timedOut)
    return `the evaluator warmup timed out after ${timeoutMs} ms`;
  if (!run.reported)
    return "the evaluator warmup ended without a reported status";
  if (/reached a deadlock/.test(run.output))
    return "the evaluator warmup reached a deadlock";
  if (!foundCounterexample(run, "violated"))
    return `the evaluator warmup did not report a counterexample for violated: exit ${run.code}; the checker said: ${outputTail(run.output)}`;
  return undefined;
}

/** Run one tiny verification that ends in a counterexample, so Quint installs
    its Rust evaluator before the checks run in parallel. Quint writes the
    evaluator in place: two processes that find a counterexample at once can
    extract a half-written archive, so the lock lets one install it. A probe
    that cannot run under the lock, or does not end in the expected
    counterexample, fails the warmup so no check runs unlocked. */
export async function warmRustEvaluator(
  index: Pick<HubModelIndex, "tools" | "timeoutMs">,
  env: Record<string, string | undefined>,
  scratch: string,
  endpoint: string | undefined,
): Promise<WarmOutcome> {
  const lock = lockPath(env);
  const waitMs = index.timeoutMs + LOCK_MARGIN_MS;
  const release = await takeLock(lock, waitMs);
  if (release === undefined)
    return failed(
      "evaluator-warmup",
      `the evaluator warmup lock was not acquired within ${waitMs} ms`,
    );
  try {
    const work = join(scratch, "evaluator-warmup");
    mkdirSync(work, { recursive: true });
    const model = join(work, "probe.qnt");
    writeFileSync(model, PROBE_MODEL);
    const run = await runRooted(
      [
        "bunx",
        "--package",
        `@informalsystems/quint@${index.tools.quint}`,
        "quint",
        "verify",
        model,
        "--main=probe",
        "--backend=apalache",
        `--apalache-version=${index.tools.apalache}`,
        "--max-steps=1",
        "--invariant=violated",
        ...(endpoint === undefined ? [] : [`--server-endpoint=${endpoint}`]),
      ],
      { cwd: work, env, timeoutSec: index.timeoutMs / 1000 },
    );
    const problem = probeProblem(run, index.timeoutMs);
    return problem === undefined
      ? ok(undefined)
      : failed("evaluator-warmup", problem);
  } finally {
    release();
  }
}
