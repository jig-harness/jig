// Scope: carry the obligations of one source partition over to the work
// partition. Recording, applying and confirming are separate transactions, so
// a stop between any two leaves the obligation for the next drain: after a
// delivery, after a read or when the Hub starts.
import { setImmediate } from "node:timers/promises";
import type {
  Decision,
  SourcePosition,
  StorageRefusal,
} from "../storage/index.ts";
import { faultKind, type OnDefect } from "./defect.ts";
import type { StoragePort } from "./storage-port.ts";

export type DrainStorage = StoragePort<
  | "nextSourceInvalidation"
  | "applySourceInvalidation"
  | "confirmSourceInvalidation"
>;

export interface DrainOptions {
  readonly nowMs: () => number;
  /** The most obligations one drain carries over. */
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export type DrainResult = {
  /** Obligations this drain confirmed. */
  readonly confirmed: number;
} & (
  | {
      /** `drained`: none is left. `stopped`: the limit or the signal ended it. */
      readonly end: "drained" | "stopped";
    }
  /** The storage refused a step. */
  | { readonly end: "refused"; readonly code: StorageRefusal }
);

const DRAIN_LIMIT = 200;

async function carryOver(
  storage: DrainStorage,
  position: SourcePosition,
  nowMs: () => number,
): Promise<Decision> {
  const applied = await storage.applySourceInvalidation(position);
  return applied.ok
    ? await storage.confirmSourceInvalidation(position, nowMs())
    : applied;
}

/** Whether a refused step is worth one more look: another drain may have
 * carried the same obligation over between the read and the write. */
function overtaken(
  code: StorageRefusal,
  position: SourcePosition,
  earlier: SourcePosition | undefined,
): boolean {
  return (
    code === "stale-evidence" &&
    (earlier?.target !== position.target ||
      earlier.watermark !== position.watermark)
  );
}

export async function drainSourceInvalidations(
  storage: DrainStorage,
  partition: string,
  options: DrainOptions,
): Promise<DrainResult> {
  const limit = options.limit ?? DRAIN_LIMIT;
  let confirmed = 0;
  let refused: SourcePosition | undefined;
  let deadline = performance.now() + 8;
  for (let step = 0; step < limit; step += 1) {
    // A recovered backlog may have many immediately runnable decisions.
    if (performance.now() >= deadline) {
      await setImmediate();
      deadline = performance.now() + 8;
    }
    if (options.signal?.aborted) break;
    const position = await storage.nextSourceInvalidation(partition);
    if (position === undefined) return { confirmed, end: "drained" };
    const decision = await carryOver(storage, position, options.nowMs);
    if (decision.ok) {
      confirmed += 1;
    } else if (overtaken(decision.code, position, refused)) {
      refused = position;
    } else {
      return { confirmed, end: "refused", code: decision.code };
    }
  }
  return { confirmed, end: "stopped" };
}

export interface WorkNotice {
  readonly storage: DrainStorage;
  readonly nowMs: () => number;
  readonly onDefect?: OnDefect;
}

/** Drain after a change that is already durable: a failure here undoes nothing,
 * so it is reported and left to the next drain. */
export async function notifyWork(
  { storage, nowMs, onDefect }: WorkNotice,
  partition: string,
  signal?: AbortSignal,
): Promise<void> {
  const report = (cause: string) =>
    onDefect?.({ stage: "drain", partition, cause });
  try {
    const drained = await drainSourceInvalidations(storage, partition, {
      nowMs,
      ...(signal === undefined ? {} : { signal }),
    });
    if (drained.end === "refused") report(drained.code);
  } catch (error) {
    report(faultKind(error));
  }
}
