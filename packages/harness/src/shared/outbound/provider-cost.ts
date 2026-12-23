/**
 * What a pass on a provider account cost, and its row in the hourly cost
 * ledger (design/outbound-calls.md § Model providers).
 *
 * The cost is the one the harness or the provider reported; else what the
 * account's configured price (`models[].price`, dollars per million input
 * and output tokens) gives the tokens the pass reported, marked as an
 * estimate; else unknown, which the account's day counts at the pass's
 * reservation. Where only some requests reported a cost, those costs stand and
 * the price covers the other requests' tokens alone; with no price, or when
 * some step or event could not be read so unpriced tokens are `null`, the cost
 * is unknown and the day counts what was reported beside the reservation. A
 * flat-rate plan's pass is not priced per token: its row says so in its unit.
 * A pass more than one model ran is priced model by model, and is unknown
 * when any of them has no price.
 *
 * The ledger row is the shape every system's is: the system
 * `model-provider:<provider>`, the credential a hash of the account's
 * identity, the operation the stage that ran, the cost in micro-dollars.
 */
import { credentialKey } from "../../../../../plugin/shared/outbound/budget.ts";
import {
  reconcileCall,
  recordCall,
} from "../../../../../plugin/shared/outbound/ledger.ts";
import {
  MICROS_PER_DOLLAR,
  pricedMicros,
  type TokenPrice,
} from "./provider-money.ts";

/** The tokens, model and cost a harness read from a pass's usage output. */
export interface PassUsage {
  inputTokens: number;
  outputTokens: number;
  model: string | null;
  /** The cost of the whole usage the program or the provider reported, US dollars; `null` when none was. */
  costUsd: number | null;
  /** The cost some requests reported, US dollars, and the tokens of those that reported none (`null` when some step or event could not be read, so the pass cannot be priced from tokens). */
  partlyReported?:
    | {
        costUsd: number;
        unpricedInputTokens: number;
        unpricedOutputTokens: number;
      }
    | {
        costUsd: number;
        unpricedInputTokens: null;
        unpricedOutputTokens: null;
      };
  /** The same tokens by kind, where the harness separates them: the uncached input, the cache-written and cache-read input, and the output. */
  tokens?: {
    input: number;
    cacheWrite: number;
    cacheRead: number;
    output: number;
  };
  /** Each model's input and output, where more than one used tokens or some name no model. */
  byModel?: {
    model: string | null;
    inputTokens: number;
    outputTokens: number;
  }[];
}

/** A pass's cost and where it came from. */
export interface PassCost {
  /** Micro-dollars; `null` when unknown. */
  costMicros: number | null;
  source: "reported" | "priced" | "flat" | "unknown";
  /** Priced from configuration rather than reported. */
  estimated: boolean;
  /** Of an unknown cost, what the requests that reported one came to, micro-dollars. */
  reportedMicros?: number;
}

/** The price `models` gives `model`: its own entry, else the one entry the list prices when it lists only one model and the transcript named no model. */
function priceOf(
  model: string | null,
  models: readonly { id: string; price?: TokenPrice }[] | null,
): TokenPrice | null {
  if (models === null) return null;
  const own = models.find((entry) => entry.id === model);
  if (own !== undefined) return own.price ?? null;
  return model === null && models.length === 1
    ? (models[0]?.price ?? null)
    : null;
}

/** A pass's cost, from what it reported and the account's billing and models. */
export function passCost(
  usage: PassUsage | null,
  billing: "pay-per-token" | "flat-rate",
  models: readonly { id: string; price?: TokenPrice }[] | null,
): PassCost {
  if (billing === "flat-rate")
    return { costMicros: 0, source: "flat", estimated: false };
  if (usage === null)
    return { costMicros: null, source: "unknown", estimated: false };
  if (usage.costUsd !== null && Number.isFinite(usage.costUsd))
    return {
      costMicros: Math.max(0, Math.round(usage.costUsd * MICROS_PER_DOLLAR)),
      source: "reported",
      estimated: false,
    };
  if (hasIncompletePartlyReported(usage)) return unknownCost(usage);
  const priced =
    usage.byModel === undefined
      ? singleModelMicros(usage, models)
      : mixedModelMicros(usage.byModel, models);
  return priced === null
    ? unknownCost(usage)
    : { costMicros: priced, source: "priced", estimated: true };
}

function hasIncompletePartlyReported(usage: PassUsage): boolean {
  const part = usage.partlyReported;
  return (
    part !== undefined &&
    (part.unpricedInputTokens === null || part.unpricedOutputTokens === null)
  );
}

function singleModelMicros(
  usage: PassUsage,
  models: readonly { id: string; price?: TokenPrice }[] | null,
): number | null {
  const price = priceOf(usage.model, models);
  return price === null ? null : estimateMicros(usage, price);
}

/** Each model's tokens at its own price; `null` when any has none, or its requests named no model. */
function mixedModelMicros(
  byModel: NonNullable<PassUsage["byModel"]>,
  models: readonly { id: string; price?: TokenPrice }[] | null,
): number | null {
  let total = 0;
  for (const use of byModel) {
    const price = use.model === null ? null : priceOf(use.model, models);
    const priced =
      price === null
        ? null
        : pricedMicros(
            { input: use.inputTokens, output: use.outputTokens },
            price,
          );
    if (priced === null) return null;
    total += priced;
  }
  return total;
}

/** An unknown cost, keeping what some of the pass's requests reported. */
function unknownCost(usage: PassUsage): PassCost {
  const unknown: PassCost = {
    costMicros: null,
    source: "unknown",
    estimated: false,
  };
  const part = usage.partlyReported;
  return part === undefined || !Number.isFinite(part.costUsd)
    ? unknown
    : { ...unknown, reportedMicros: reportedMicrosOf(part.costUsd) };
}

function reportedMicrosOf(costUsd: number): number {
  return Math.max(0, Math.round(costUsd * MICROS_PER_DOLLAR));
}

/** What `price` gives the tokens no cost was reported for, added to the costs that were; `null` when the price does not read or unpriced tokens are unknown. */
function estimateMicros(usage: PassUsage, price: TokenPrice): number | null {
  const part = usage.partlyReported;
  if (
    part !== undefined &&
    (part.unpricedInputTokens === null ||
      part.unpricedOutputTokens === null ||
      !Number.isFinite(part.costUsd))
  )
    return null;
  const priced = pricedMicros(
    {
      input: part?.unpricedInputTokens ?? usage.inputTokens,
      output: part?.unpricedOutputTokens ?? usage.outputTokens,
    },
    price,
  );
  return priced === null
    ? null
    : priced + (part === undefined ? 0 : reportedMicrosOf(part.costUsd));
}

/** The ledger's operation for a launch's action: the stage that ran. */
export function stageOperation(action: string): string {
  const stage = action === "takeover" ? "rearm" : action;
  return `${stage.slice(0, 1).toUpperCase()}${stage.slice(1)}`;
}

/** The ledger's unit for a pass's cost: micro-dollars, or `flat-rate` for a plan not priced per token. */
function passUnit(cost: Pick<PassCost, "source">): string {
  return cost.source === "flat" ? "flat-rate" : "micro-dollars";
}

/** What one pass's ledger row is written from. */
export interface PassLedgerEntry {
  provider: string;
  /** The account's identity; the row keeps its hash. */
  identity: string;
  /** The launch's action (`pickup`, `rearm`, `takeover`, `followup`, `steward`). */
  action: string;
  repository: string | null;
  cost: PassCost;
  durationMs: number;
  at: number;
  caller?: string;
  path?: string;
  /** The launch the pass ran as: the ledger counts it once, however often it is written. */
  launch?: string;
}

/** The system a provider's passes are kept under in the ledger. */
export function providerSystem(provider: string): string {
  return `model-provider:${provider}`;
}

/** Add one pass to its hourly ledger row; best effort, as every ledger write is. Whether the ledger holds it. */
export function recordPassLedger(entry: PassLedgerEntry): boolean {
  const system = providerSystem(entry.provider);
  return recordCall({
    system,
    credential: credentialKey(system, entry.identity),
    operation: stageOperation(entry.action),
    ...(entry.caller === undefined ? {} : { caller: entry.caller }),
    repository: entry.repository,
    requests: 1,
    cost: entry.cost.costMicros ?? entry.cost.reportedMicros ?? null,
    unknownCost: entry.cost.costMicros === null,
    unit: passUnit(entry.cost),
    estimated: entry.cost.estimated,
    durationMs: entry.durationMs,
    at: entry.at,
    ...(entry.path === undefined ? {} : { path: entry.path }),
    ...(entry.launch === undefined ? {} : { once: `pass:${entry.launch}` }),
  });
}

/** What a pass's reconciled ledger correction is written from. */
export interface PassLedgerReconciliation
  extends Omit<PassLedgerEntry, "launch"> {
  /** The launch being corrected. */
  launch: string;
  /** Any known cost already recorded when the pass first closed as unknown, micro-dollars. */
  priorCostMicros?: number;
}

/** Correct an unknown pass's hourly ledger row once its cost is known, or write it whole if the first write never landed. Idempotent per launch. */
export function reconcilePassLedger(entry: PassLedgerReconciliation): boolean {
  const system = providerSystem(entry.provider);
  return reconcileCall({
    system,
    credential: credentialKey(system, entry.identity),
    operation: stageOperation(entry.action),
    ...(entry.caller === undefined ? {} : { caller: entry.caller }),
    repository: entry.repository,
    requests: 1,
    cost: entry.cost.costMicros ?? entry.cost.reportedMicros ?? null,
    unknownCost: entry.cost.costMicros === null,
    unit: passUnit(entry.cost),
    estimated: entry.cost.estimated,
    durationMs: entry.durationMs,
    at: entry.at,
    ...(entry.path === undefined ? {} : { path: entry.path }),
    initialOnce: `pass:${entry.launch}`,
    reconcileOnce: `pass-reconcile:${entry.launch}`,
    ...(entry.priorCostMicros === undefined
      ? {}
      : { priorCost: entry.priorCostMicros }),
  });
}
