import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as shared from "../../../../packages/harness/src/shared/gh-conditional.ts";
import * as drive from "../../../../packages/harness/src/skills/drive-pr/lib/gh-conditional.ts";
import { systemClock } from "../../../../plugin/shared/clock.ts";
import { budgetGovernor, memoryBudgetStore } from "../../../../plugin/shared/outbound/budget.ts";
import { setForgeGovernor } from "../../../../plugin/shared/outbound/github-budget.ts";
import {
  githubOwnerResolver,
  sqliteOwnerStore,
} from "../../../../plugin/shared/outbound/github-owner.ts";
import { setDefaultLedgerPath } from "../../../../plugin/shared/outbound/ledger.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";

const [binding, stage, dir] = process.argv.slice(2);
if (!dir || !stage) process.exit(2);
const proc = binding === "shared" ? shared : drive;
const controller = new AbortController();
const pidFile = join(dir, "child.pid");
let cancelledAt: number | undefined;
function cancel() {
  cancelledAt ??= currentMs();
  controller.abort();
}

const budgetPath = join(dir, "budget.sqlite");
setDefaultLedgerPath(budgetPath);
const store = memoryBudgetStore();
const governor = budgetGovernor(store);
if (stage === "admission") {
  setForgeGovernor({
    ...governor,
    admit() {
      throw Object.assign(new Error("budget is locked"), { code: "SQLITE_BUSY" });
    },
  });
  const sleep = systemClock.sleep;
  systemClock.sleep = (ms, signal) => {
    // Admission hit contention and is waiting to retry on a new pacing slot.
    cancel();
    return sleep(ms, signal);
  };
} else if (stage === "owner" || stage === "transport-scope") {
  setForgeGovernor(
    governor,
    githubOwnerResolver({ owners: sqliteOwnerStore(budgetPath), budget: store }),
    false,
  );
} else {
  setForgeGovernor(governor, null, false);
}

const context = { timeoutSec: 8, signal: controller.signal };
const path = stage.endsWith("scope")
  ? "repos/{owner}/{repo}/issues"
  : "repos/o/r/issues";
const pending =
  stage === "conditional"
    ? proc.ghConditionalGet(path, context)
    : proc.ghObservedSlurp(path, {
        ...context,
        guarding: binding === "drive-pr",
        // Supply the cache scope to exercise the transport's separate
        // repository discovery for a path with placeholders.
        ...(stage.endsWith("-scope") ? { repository: "o/r" } : {}),
      });

let pid: number | undefined;
let childWasRunning = false;
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

if (stage !== "admission") {
  const deadline = currentMs() + 4_000;
  while (pid === undefined && currentMs() < deadline) {
    if (existsSync(pidFile)) {
      const written = Number(readFileSync(pidFile, "utf8"));
      if (written > 0) pid = written;
    }
    if (pid === undefined) await systemClock.sleep(10);
  }
  childWasRunning = pid !== undefined && running(pid);
  cancel();
}

const result = await pending;
const elapsedMs = cancelledAt === undefined ? null : currentMs() - cancelledAt;
// Some runners return after sending SIGKILL, before the child is reaped.
const reapDeadline = currentMs() + 1_500;
while (pid !== undefined && running(pid) && currentMs() < reapDeadline)
  await systemClock.sleep(10);
const childGone = pid !== undefined && !running(pid);
console.log(
  JSON.stringify({
    cancelled: "aborted" in result && result.aborted,
    elapsedMs,
    childWasRunning,
    childGone,
  }),
);
