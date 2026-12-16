/**
 * Run in a child whose home is the test's own: an OpenCode Go account's
 * re-arm launch, reserved as the tick reserves it, whose wrapper resolves the
 * credential and finds the rolling usage window spent
 * (`usage-launch.test.ts`). Prints what happened as one JSON line.
 *
 * argv: the credential command's script, the workspace, the account's
 * configuration directory, and `unrecorded` to make the park unwritable.
 */
import {
  budgetGovernor,
  memoryBudgetStore,
} from "../../shared/outbound/budget.ts";
import { dayPasses } from "../../shared/outbound/provider-budget.ts";
import { capDay } from "../../shared/outbound/provider-money.ts";
import { ok } from "../../shared/outcome.ts";
import { currentIso, currentMs, isoFromMs } from "../../shared/time.ts";
import { dump } from "../../shared/yaml.ts";
import { slotTable } from "../lib/accounts.ts";
import {
  type LaunchRecord,
  newRecordId,
  type ReadRecord,
  readEnded,
  writeRecord,
} from "../lib/launches.ts";
import { unrecordedWalls } from "../lib/launch-exits.ts";
import { parseMachineConfigText } from "../lib/machine-config.ts";
import { launchCredential, stampProvider } from "../lib/provider-launch.ts";
import { reserveLaunch } from "../lib/provider-spend.ts";
import { accountWall } from "../lib/walls.ts";
import { stateRoot } from "../receipts.ts";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What the child prints. */
export interface UsageLaunchResult {
  /** The rolling window's reset the usage endpoint answered. */
  reset: string;
  reservedBefore: number;
  started: boolean;
  settled: boolean;
  /** The launch's record as the tick reads it once it ended. */
  ended: ReadRecord | null;
  reservedAfter: number;
  wallResetAt: string | null;
  /** Whether the account takes a launch before, and just after, the reset. */
  walledBefore: boolean;
  walledAfter: boolean;
  /** The usage requests the wrapper sent. */
  sent: number;
  /** Whether admission closes the account on this launch's unrecorded wall. */
  closedUnrecorded: boolean;
  /** Whether the launch's exit says its park could not be recorded. */
  exitUnrecorded: boolean;
}

async function main(): Promise<void> {
  const [credentialScript, workspace, configDir, mode] = process.argv.slice(
    2,
  ) as [string, string, string, string | undefined];
  // A file where the walls directory goes: no park can be written.
  if (mode === "unrecorded") {
    mkdirSync(stateRoot(), { recursive: true });
    writeFileSync(join(stateRoot(), "walls"), "");
  }
  const parsed = parseMachineConfigText(
    dump({
      credential_command: [process.execPath, credentialScript],
      accounts: [
        {
          name: "go",
          kind: "provider",
          harness: "opencode",
          provider: "opencode-go",
          base_url: "https://opencode.ai/zen/go/v1",
          credential: "op://Jig/opencode-go/credential",
          billing: "flat-rate",
          config_dir: configDir,
        },
      ],
    }),
    "machine",
  );
  if (!parsed.ok) throw new Error(parsed.failure.reason);
  const machine = parsed.value;
  const account = machine.accounts[0] as (typeof machine.accounts)[number];
  const now = currentMs();
  const reset = isoFromMs(now + 2 * 3_600_000);
  const at = (hours: number) => isoFromMs(now + hours * 3_600_000);
  let sent = 0;
  const fetchImpl = (async () => {
    sent++;
    return new Response(
      JSON.stringify({
        usage: {
          rolling: { status: "rate-limited", percent: 100, resetsAt: reset },
          weekly: { status: "ok", percent: 40, resetsAt: at(60) },
          monthly: { status: "ok", percent: 20, resetsAt: at(400) },
        },
      }),
    );
  }) as unknown as typeof fetch;

  const record: LaunchRecord = {
    version: 1,
    id: newRecordId(),
    token: "token-usage",
    action: "rearm",
    repo: "example-org/alpha",
    repoPath: workspace,
    pr: 7,
    item: null,
    account: account.name,
    vendor: account.vendor,
    configDir: account.configDir,
    wallBackoffMs: 3_600_000,
    replaces: null,
    facts: "generation 1, exit 8, heartbeat x",
    createdAt: currentIso(),
    workspace: { id: "ws-1", path: workspace },
    attempts: [],
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
  };
  stampProvider(record, account);
  writeRecord(record);
  reserveLaunch({ account }, record, now);
  const day = capDay(now, "UTC");
  const reservedBefore = dayPasses(account.identity, day).length;

  let settled = false;
  const started = await launchCredential(
    record,
    async () => {
      settled = true;
    },
    () => ok(machine),
    { fetchImpl, governor: budgetGovernor(memoryBudgetStore()) },
  );
  // The unwritable park's stand-in goes, so the walls read again as none written.
  if (mode === "unrecorded") rmSync(join(stateRoot(), "walls"));
  const ended = readEnded(record.id);
  const result: UsageLaunchResult = {
    reset,
    reservedBefore,
    started,
    settled,
    ended,
    reservedAfter: dayPasses(account.identity, day).length,
    wallResetAt: accountWall(account, now)?.resetAt ?? null,
    walledBefore: slotTable([account], [], now)[0]?.wall !== null,
    walledAfter:
      slotTable([account], [], now + 2 * 3_600_000 + 1)[0]?.wall !== null,
    sent,
    closedUnrecorded:
      ended !== null &&
      slotTable([account], [ended], now)[0]?.wallUnrecorded === true,
    exitUnrecorded: unrecordedWalls([record.id]).includes(record.id),
  };
  console.log(JSON.stringify(result));
}

if (import.meta.main) await main();
