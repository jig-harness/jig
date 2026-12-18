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
import { currentMs } from "../../../plugin/shared/time.ts";
import { runRooted } from "../../packages/child.ts";
import { sha256 } from "./catalog-ops.ts";
import type { HubModelIndex } from "./index-types.ts";

const POLL_MS = 100;
/** How long past a probe's own deadline its lock may stay before it is stale. */
const LOCK_MARGIN_MS = 60_000;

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
    than any probe may run is stale. */
async function takeLock(
  lock: string,
  waitMs: number,
): Promise<(() => void) | undefined> {
  const deadline = currentMs() + waitMs;
  for (;;) {
    if (claim(lock)) return () => rmSync(lock, { force: true });
    try {
      if (currentMs() - statSync(lock).mtimeMs > waitMs) {
        rmSync(lock, { force: true });
        continue;
      }
    } catch {
      // Another holder released it between the claim and the stat.
      continue;
    }
    if (currentMs() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** Run one tiny verification that ends in a counterexample, so Quint installs
    its Rust evaluator before the checks run in parallel. Quint writes the
    evaluator in place: two processes that find a counterexample at once can
    extract a half-written archive, so the lock lets one install it. */
export async function warmRustEvaluator(
  index: Pick<HubModelIndex, "tools" | "timeoutMs">,
  env: Record<string, string | undefined>,
  scratch: string,
  endpoint: string | undefined,
): Promise<void> {
  const lock = lockPath(env);
  const release = await takeLock(lock, index.timeoutMs + LOCK_MARGIN_MS);
  try {
    const work = join(scratch, "evaluator-warmup");
    mkdirSync(work, { recursive: true });
    const model = join(work, "probe.qnt");
    writeFileSync(model, PROBE_MODEL);
    await runRooted(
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
  } finally {
    release?.();
  }
}
