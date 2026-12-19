/**
 * The end of a launch, settled by its wrapper before the exit is published
 * (design/outbound-calls.md § Model providers). On every account, the
 * launch's usage is recorded once in its pass-usage row (`pass-usage.ts`):
 * a subscription account's tokens, read through its harness's `usage`
 * operation, with no cost, no reservation and no ledger row of its own. A
 * launch on a provider account is settled further:
 *
 * 1. **Its cost.** The usage its sessions' transcripts report
 *    (`provider-usage.ts`) is costed: the reported cost, else the configured
 *    price, else unknown (`shared/outbound/provider-cost.ts`). The budget
 *    record replaces the launch's reservation with it, on the day it ended
 *    (`shared/outbound/provider-budget.ts`), and the hourly ledger gains the
 *    pass under `model-provider:<provider>` and its stage. A flat-rate
 *    plan's pass is recorded as flat, not priced per token.
 *    Each of the three writes (the budget row, the pass-usage row and the
 *    ledger's) is keyed by the launch, so one that failed is written again
 *    and settling the same launch again adds nothing.
 * 2. **Its refusal.** A pass of the wrapper's own (a pickup's, a follow-up's,
 *    a steward's) that failed on a provider's refusal parks its account by
 *    class (`provider-park.ts`). A drive's refusal reaches the account through
 *    the drive's park (`drive-wall.ts`), since the drive reads its passes'
 *    transcripts itself.
 * 3. **Its ceiling.** A pass whose known cost passed the account's per-run
 *    ceiling says so in the wrapper's log; its row keeps both amounts for
 *    `jig budget`.
 * 4. **Its sessions.** Once the exit is recorded, with the cost read and the
 *    redacted copy kept, the original transcripts of the launch's sessions
 *    leave the account's directory (`removeProviderSessions`,
 *    `provider-transcripts.ts`).
 *
 * Best effort: nothing here keeps the exit from being recorded.
 */
import { listedProviderModel } from "../../shared/machine-file/provider-account.ts";
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import {
  isPickupDelegation,
  type PickupDelegation,
} from "../../shared/closing-report.ts";
import { swallow } from "../../shared/errors.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { settlePass } from "../../shared/outbound/provider-budget.ts";
import {
  type PassCost,
  type PassUsage,
  passCost,
  recordPassLedger,
  stageOperation,
} from "../../shared/outbound/provider-cost.ts";
import { dollarsText, microsOf } from "../../shared/outbound/provider-money.ts";
import { classifyProviderRefusal } from "../../shared/outbound/provider-refusal.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import { readKeptReport } from "./closing-report-store.ts";
import { isDrive, type LaunchRecord } from "./launches.ts";
import { existingStateDb } from "./state.ts";
import {
  type MachineAccount,
  type MachineConfig,
  readMachineConfig,
} from "./machine-config.ts";
import { credentialResolved } from "./provider-credential.ts";
import type { ProviderAccount } from "../../shared/machine-file/provider-account.ts";
import { parkForRefusal, parkZone } from "./provider-park.ts";
import { launchItem, spendOf } from "./provider-spend.ts";
import {
  type LaunchUsageRead,
  launchSessions,
  launchUsageRead,
} from "./provider-usage.ts";
import {
  type PassUsageRow,
  type PassUsageWrite,
  passUsageRow,
  recordPassUsage,
} from "./pass-usage.ts";
import { removeLaunchTranscripts } from "./provider-transcripts.ts";
import type { Ran } from "./run-stage.ts";

/** The caller a pass's ledger row names: the dispatcher that started it. */
const CALLER = "dispatch";

/** How often a provider launch's writes are tried, and how long between tries. */
const SETTLE_ATTEMPTS = 3;
const SETTLE_RETRY_MS = 100;

/** The machine file's account the launch was admitted on, by its name and identity; `undefined` when it no longer lists one. */
function accountOf(
  record: LaunchRecord,
  machine: MachineConfig | null,
): MachineAccount | undefined {
  return machine?.accounts.find(
    (a) =>
      a.name === record.account &&
      a.identity === record.provider?.identity &&
      a.provider !== undefined,
  );
}

/** The session id the pass's program printed at its start, for a harness that prints one. */
function printedSession(
  record: LaunchRecord,
  ran: Pick<Ran, "head">,
): string | null {
  const harness = harnessNamed(record.vendor);
  return harness?.capabilities.sessionId === "printed" && !isDrive(record)
    ? harness.sessionIdIn(ran.head)
    : null;
}

type ProviderRecord = LaunchRecord & {
  provider: NonNullable<LaunchRecord["provider"]>;
};

type ProviderRun = Pick<
  Ran,
  | "code"
  | "head"
  | "output"
  | "errors"
  | "usage"
  | "model"
  | "refusal"
  | "interrupted"
  | "timedOut"
  | "outputTruncated"
> &
  Partial<Pick<Ran, "signal" | "started" | "exited">>;

/**
 * `usage` as the account's price list reads it: where the usage names no model,
 * under the model the pass was started on, matched to a `models[].id` written
 * in full, without its variant, or without its provider prefix. A model the
 * list lacks keeps its own name, so no other entry prices it.
 */
function pricedUsage(
  usage: PassUsage | null,
  resolved: string | null | undefined,
  provider: ProviderAccount | undefined,
): PassUsage | null {
  if (usage === null || usage.model !== null || resolved == null) return usage;
  const listed = provider && listedProviderModel(provider, resolved);
  return { ...usage, model: listed ?? resolved };
}

/**
 * The price list that can price `usage`: none where it names no model and the
 * harness routes among providers' models, since a launch that named none left
 * the program to choose, and the list's one entry says nothing of its choice.
 */
function priceList(
  vendor: string,
  usage: PassUsage | null,
  provider: ProviderAccount | undefined,
) {
  if (usage?.model === null && harnessNamed(vendor)?.parseProviderModel)
    return null;
  return provider?.models ?? null;
}

/** Read authoritative usage, including a stream collector's explicit unknown result. */
function usageOf(
  record: LaunchRecord,
  ran: ProviderRun,
  root: string,
): LaunchUsageRead {
  // A null collector result must never fall back to the bounded diagnostic tail.
  if (ran.usage !== undefined)
    return {
      usage: ran.usage,
      sessionModel: ran.usage?.model ?? null,
      subagents: null,
    };
  const read = launchUsageRead(
    record,
    launchSessions(record, printedSession(record, ran), root),
  );
  if (
    read.usage !== null ||
    ran.code !== 0 ||
    record.vendor !== "opencode" ||
    ran.output === undefined
  )
    return read;

  const printed = harnessNamed(record.vendor)?.usage(ran.output);
  return {
    usage: printed?.ok === true ? printed.value : null,
    sessionModel: printed?.ok === true ? printed.value.model : null,
    subagents: null,
  };
}

/** Whether a launch may have left a model step unfinished. Scale each drive by its pass completion report. */
function providerPassIncomplete(
  record: ProviderRecord,
  ran: ProviderRun,
  drivePassesCompleted: boolean,
): boolean {
  const complete = isDrive(record) ? drivePassesCompleted : ran.code === 0;
  return (
    !complete ||
    ran.interrupted === true ||
    ran.timedOut === true ||
    ran.outputTruncated === true ||
    ran.signal != null ||
    ran.refusal != null
  );
}

/** What the launch cost, from its sessions' usage and the account's billing and models; `partial` where its usage covers only the steps that finished. */
function costOf(
  record: ProviderRecord,
  account: MachineAccount | undefined,
  ran: ProviderRun,
  at: { root: string; drivePassesCompleted: boolean },
): { read: LaunchUsageRead; cost: PassCost; partial: boolean } {
  const provider = account?.provider;
  const read = usageOf(record, ran, at.root);
  const usage = read.usage;
  const billing = provider?.billing ?? "pay-per-token";
  const priced = pricedUsage(usage, ran.model, provider);
  const models = priceList(record.vendor, priced, provider);
  const cost = passCost(priced, billing, models);
  if (
    record.vendor !== "opencode" ||
    !providerPassIncomplete(record, ran, at.drivePassesCompleted)
  )
    return { read, cost, partial: false };

  // A flat-rate plan has no unobserved monetary cost, but the tokens still
  // describe only completed steps and must not be presented as complete.
  if (billing === "flat-rate") return { read, cost, partial: true };

  // Unknown cost keeps the whole reservation beside the completed steps'
  // known cost, covering requests without a finished event.
  const observedMicros = cost.costMicros ?? cost.reportedMicros;
  return {
    read,
    partial: true,
    cost: {
      source: "unknown",
      costMicros: null,
      estimated: false,
      ...(observedMicros == null ? {} : { reportedMicros: observedMicros }),
    },
  };
}

/** The row a launch that reserved nothing is recorded under, reserving what a launch on its account reserves now. */
function fallbackRow(
  record: ProviderRecord,
  account: MachineAccount | undefined,
  nowMs: number,
) {
  const reading = account === undefined ? null : spendOf(account, nowMs);
  return {
    launch: record.id,
    account: record.provider.identity,
    provider: record.provider.provider,
    stage: stageOperation(record.action),
    item: launchItem(record),
    repository: record.repo.toLowerCase(),
    reservedMicros: reading?.reservationMicros ?? 0,
  };
}

/** Say in the wrapper's log that a pass cost more than its account's per-run ceiling. */
function sayOverCeiling(
  record: LaunchRecord,
  account: MachineAccount | undefined,
  cost: PassCost,
): void {
  const perRun = account?.provider?.spendCap?.perRun ?? null;
  const ceiling = perRun === null ? null : microsOf(perRun);
  const known = cost.costMicros ?? cost.reportedMicros ?? null;
  if (ceiling === null || known === null || known <= ceiling) return;
  console.error(
    `jig dispatch run: the pass on ${record.account} cost ${cost.costMicros === null ? "at least " : ""}${dollarsText(known)}, past its per-run ceiling of ${dollarsText(ceiling)}`,
  );
}

/** The pickup delegation the pass's own agent-authored closing report recorded. */
function reportedDelegation(
  record: Pick<LaunchRecord, "id" | "action">,
  root: string,
): Outcome<PickupDelegation | null, "read-failed"> {
  if (record.action !== "pickup") return ok(null);
  let reportJson: string | null | undefined;
  try {
    const row = existingStateDb(root)
      ?.query("SELECT report FROM launches WHERE id = ?")
      .get(record.id) as { report: string | null } | null | undefined;
    reportJson = row?.report;
  } catch (error) {
    swallow(error, "a pickup's closing report was not read for delegation");
    return failed(
      "read-failed",
      "a pickup's closing report could not be read for delegation",
      error,
    );
  }
  const kept = readKeptReport(reportJson);
  if (kept?.by !== "agent") return ok(null);
  return ok(
    isPickupDelegation(kept.report.delegation) ? kept.report.delegation : null,
  );
}

/** Write the launch's pass-usage row once (`pass-usage.ts`). */
function writeUsage(
  record: LaunchRecord,
  ran: ProviderRun,
  row: {
    read: LaunchUsageRead;
    billing: PassUsageRow["billing"];
    costMicros: number | null;
    partial: boolean;
  },
  at: { nowMs: number; root: string },
  fallbackDelegation = false,
): PassUsageWrite {
  const delegation = reportedDelegation(record, at.root);
  // Give a transient report read every bounded settlement retry. A persistent
  // failure must not discard the pass's usage row: `unknown` is the durable
  // representation for a pickup whose delegation could not be established.
  if (!delegation.ok && !fallbackDelegation) return "unwritten";
  return recordPassUsage(
    passUsageRow({
      record,
      ran,
      usage: row.read.usage,
      sessionModel: row.read.sessionModel,
      subagents: row.read.subagents,
      delegation: delegation.ok ? delegation.value : null,
      billing: row.billing,
      costMicros: row.costMicros,
      partial: row.partial,
      nowMs: at.nowMs,
    }),
    at.root,
  );
}

/** The budget settlement fields derived from one completed provider pass. */
function budgetEnd(
  record: ProviderRecord,
  ran: ProviderRun,
  usage: PassUsage | null,
  cost: ReturnType<typeof passCost>,
  zone: string,
  at: number,
) {
  return {
    launch: record.id,
    costMicros: cost.costMicros ?? cost.reportedMicros ?? null,
    source: cost.source,
    model: usage?.model ?? ran.model ?? null,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    zone,
    at,
  };
}

/** Settle the provider budget before recording the matching usage row. */
function settleBudget(
  record: ProviderRecord,
  account: MachineAccount | undefined,
  ran: ProviderRun,
  usage: PassUsage | null,
  cost: ReturnType<typeof passCost>,
  nowMs: number,
): boolean {
  return settlePass(
    budgetEnd(record, ran, usage, cost, parkZone(account), nowMs),
    fallbackRow(record, account, nowMs),
  );
}

/** Make each write that has not landed, a bounded number of times; each is safe to repeat. */
function writeAll(writes: readonly (() => boolean)[]): void {
  let pending = writes;
  for (let attempt = 1; ; attempt++) {
    pending = pending.filter((write) => !write());
    if (pending.length === 0 || attempt === SETTLE_ATTEMPTS) return;
    Bun.sleepSync(SETTLE_RETRY_MS);
  }
}

/** Record what the launch cost, on the budget record and the ledger. */
function settleCost(
  record: ProviderRecord,
  account: MachineAccount | undefined,
  ran: ProviderRun,
  at: { nowMs: number; root: string; drivePassesCompleted: boolean },
): void {
  const { nowMs } = at;
  const { read, cost, partial } = costOf(record, account, ran, at);
  const billing = account?.provider?.billing ?? "pay-per-token";
  const row = { read, billing, costMicros: cost.costMicros, partial };
  let usageAttempts = 0;
  writeAll([
    () => settleBudget(record, account, ran, read.usage, cost, nowMs),
    () =>
      writeUsage(record, ran, row, at, ++usageAttempts === SETTLE_ATTEMPTS) !==
      "unwritten",
    () =>
      recordPassLedger({
        launch: record.id,
        provider: record.provider.provider,
        identity: record.provider.identity,
        action: record.action,
        repository: record.repo.toLowerCase(),
        cost,
        durationMs: Math.max(0, nowMs - parseMs(record.createdAt)),
        at: nowMs,
        caller: CALLER,
      }),
  ]);
  sayOverCeiling(record, account, cost);
}

/** The provider's refusal a failed pass printed; a drive normally records it itself, while this fallback preserves a refusal when that state write failed. */
function ownPassRefusal(
  ran: Pick<Ran, "code" | "output" | "errors" | "refusal">,
  nowMs: number,
) {
  if (ran.code === null || ran.code === 0) return null;
  if (ran.refusal !== undefined) return ran.refusal;
  return classifyProviderRefusal(
    `${ran.output ?? ""}\n${ran.errors ?? ""}`,
    nowMs,
  );
}

/** What a provider launch's end did about a refusal: whether the pass failed on one, and whether its park was written. */
export interface RefusalEnd {
  refused: boolean;
  parked: boolean;
}

/** Park the account of a pass of the wrapper's own that failed on a provider's refusal. */
function parkOnRefusal(
  record: LaunchRecord,
  account: MachineAccount | undefined,
  machine: MachineConfig | null,
  ran: Pick<Ran, "code" | "output" | "errors" | "refusal">,
  at: { nowMs: number; root: string },
): RefusalEnd {
  const refusal = ownPassRefusal(ran, at.nowMs);
  if (refusal === null) return { refused: false, parked: true };
  const parked = parkForRefusal(record, refusal, {
    zone: parkZone(account),
    wallBackoffMs: machine?.wallBackoffMs ?? record.wallBackoffMs,
    flatRate: account?.provider?.billing === "flat-rate",
    observedMs: at.nowMs,
    root: at.root,
  });
  return { refused: true, parked };
}

/** Record a subscription account's launch's usage: its tokens only, with no cost, reservation or ledger row. */
function settleSubscriptionUsage(
  record: LaunchRecord,
  ran: ProviderRun,
  root: string,
): void {
  try {
    const read = usageOf(record, ran, root);
    const row = {
      read,
      billing: "subscription" as const,
      costMicros: null,
      partial: false,
    };
    const at = { nowMs: currentMs(), root };
    let usageAttempts = 0;
    writeAll([
      () =>
        writeUsage(
          record,
          ran,
          row,
          at,
          ++usageAttempts === SETTLE_ATTEMPTS,
        ) !== "unwritten",
    ]);
  } catch (error) {
    swallow(error, "the subscription launch's usage was not recorded");
  }
}

/**
 * Settle a launch as its wrapper ends it: a subscription account's records
 * its usage alone; a provider account's is settled whole. Says whether a provider refusal was read, and its
 * park written, so the wrapper keeps its startup classifier from walling the
 * account again, and records an unwritten park as an unrecorded wall.
 */
export function settleProviderEnd(
  record: LaunchRecord,
  ran: ProviderRun,
  options: {
    readMachine?: () => ReturnType<typeof readMachineConfig>;
    root?: string;
    drivePassesCompleted?: boolean;
    driveRefusalRecorded?: boolean;
  } = {},
): RefusalEnd {
  const provider = record.provider;
  if (provider === undefined) {
    settleSubscriptionUsage(record, ran, options.root ?? stateRoot());
    return { refused: false, parked: true };
  }
  try {
    const at = {
      nowMs: currentMs(),
      root: options.root ?? stateRoot(),
      drivePassesCompleted: options.drivePassesCompleted ?? false,
    };
    const read = (options.readMachine ?? (() => readMachineConfig()))();
    const machine = read.ok ? read.value : null;
    const account = accountOf(record, machine);
    settleCost({ ...record, provider }, account, ran, at);
    if (options.driveRefusalRecorded === true)
      return { refused: true, parked: true };
    const end = parkOnRefusal(record, account, machine, ran, at);
    if (
      !end.refused &&
      ran.code === 0 &&
      !providerPassIncomplete(
        { ...record, provider },
        ran,
        at.drivePassesCompleted,
      )
    ) {
      credentialResolved(
        {
          name: record.account,
          vendor: record.vendor,
          configDir: record.configDir,
        },
        at.root,
        ran.started ?? parseMs(record.createdAt),
      );
    }
    return end;
  } catch (error) {
    swallow(error, "the provider launch's end was not settled");
    return { refused: false, parked: true };
  }
}

/**
 * Once a provider account's launch has its exit recorded: remove what its
 * harness kept of the launch's sessions from the account's directory.
 * Nothing for a subscription account's launch.
 */
export function removeProviderSessions(
  record: LaunchRecord,
  ran: Pick<Ran, "head">,
  root = stateRoot(),
  release?: () => void,
): void {
  if (record.provider === undefined) {
    release?.();
    return;
  }
  const printed = printedSession(record, ran);
  // A full round list keeps its retained sessions; the older ones it dropped stay for the idle sweep.
  const sessions = launchSessions(record, printed, root, true) ?? [
    ...(typeof record.sessionId === "string" ? [record.sessionId] : []),
    ...(printed === null ? [] : [printed]),
  ];
  removeLaunchTranscripts(record, sessions, undefined, release);
}
