import { branchPolicy } from "../../../../packages/harness/src/shared/drive/default-branch.ts";
import { readLogin } from "../../../../packages/harness/src/shared/drive/forge-login.ts";
import { ghCall } from "../../../../plugin/shared/drive/proc.ts";
import { systemClock } from "../../../../plugin/shared/clock.ts";
import { budgetGovernor, memoryBudgetStore } from "../../../../plugin/shared/outbound/budget.ts";
import { githubCredential, reuseForgeIdentity, setForgeGovernor } from "../../../../plugin/shared/outbound/github-budget.ts";
import { githubOwnerResolver, sqliteOwnerStore } from "../../../../plugin/shared/outbound/github-owner.ts";
import { claimForgeSlot } from "../../../../plugin/shared/outbound/forge-pacing.ts";
import { setDefaultLedgerPath } from "../../../../plugin/shared/outbound/ledger.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";

const path = process.env.JIG_READ_TEST_DB;
if (!path) process.exit(2);
setDefaultLedgerPath(path);
const mode = process.argv[2];
const controller = new AbortController();
const budget = memoryBudgetStore();
const governor = budgetGovernor(budget, { share: () => null });
let waited = false;

if (mode === "login-discovery") {
  reuseForgeIdentity();
  const owners = githubOwnerResolver({
    owners: sqliteOwnerStore(path),
    budget,
    governor: {
      ...governor,
      admit(...args) {
        const admitted = governor.admit(...args);
        controller.abort();
        return admitted;
      },
    },
  });
  setForgeGovernor(governor, owners, false);
  const login = await readLogin(2, controller.signal);
  console.log(JSON.stringify({ ok: login.ok, waited }));
} else if (mode?.startsWith("before-spawn-")) {
  let now = currentMs();
  Temporal.Now.instant = () => Temporal.Instant.fromEpochMilliseconds(now);
  const result = await ghCall(["api", "user", "--jq", ".login"], {
    env: { ...process.env, JIG_FORGE_BUDGET: "off" },
    timeoutSec: 1,
    signal: controller.signal,
    beforeStart: async () => {
      if (mode === "before-spawn-cancel") controller.abort();
      else now += 1_000;
    },
  });
  console.log(JSON.stringify({ ok: result.code === 0, waited }));
} else {
  setForgeGovernor(governor);
  const login = await readLogin();
  if (!login.ok || login.value !== "drive-bot") process.exit(3);
  let now = currentMs();
  Temporal.Now.instant = () => Temporal.Instant.fromEpochMilliseconds(now);
  const claimed = claimForgeSlot(githubCredential(process.env), currentMs(), path);
  if (!claimed.ok) process.exit(4);
  systemClock.sleep = async (ms, signal) => {
    waited = true;
    controller.abort();
    if (!signal?.aborted) now += ms;
  };
  if (mode === "pre-aborted-branch") controller.abort();
  const result = await branchPolicy(
    { path: process.cwd(), slug: "example/repository", defaultBranch: "main" },
    "main",
    undefined,
    controller.signal,
  );
  console.log(JSON.stringify({ ok: result.ok, waited }));
}
