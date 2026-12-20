/**
 * `deadlineRetries`: how many passes killed at their deadline this drive has
 * restarted from, kept in the drive state so the budget
 * (`drive.pass_deadline_retries`) spans every process that drives the PR. An
 * in-memory count would hand each re-arm or takeover a fresh budget, and a
 * pull request whose passes always reach the deadline would loop forever.
 *
 * `transportRetries`: how many passes this drive restarted after a confirmed
 * transient provider transport reset, kept the same way for
 * `drive.pass_transport_retries` (`provider-transport.ts`). Both counters are
 * cleared when the drive ends (converged, or the pull request closed), and
 * optional in a stored state, like `drivenBranch`: a file written before the
 * field existed reads as zero.
 */
import {
  fail,
  printCliOut,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import type { StateStore } from "./store.ts";

/** Absent, or a whole number: what a stored state may hold. */
export function isOptionalRetryCount(v: unknown): boolean {
  return v === undefined || (Number.isSafeInteger(v) && (v as number) >= 0);
}

/** The retry counters a drive state and its ledger carry, shared with a takeover. */
export interface RetryCounts {
  /** The deadline restarts already spent. */
  deadlineRetries: number;
  /** The provider transport restarts already spent; absent on older ledgers. */
  transportRetries?: number;
}

/** The ledger's retry counters from state `s`; an absent count reads as zero. */
export function ledgerRetryCounts(s: {
  deadlineRetries?: number;
  transportRetries?: number;
}): RetryCounts {
  return {
    deadlineRetries: s.deadlineRetries ?? 0,
    transportRetries: s.transportRetries ?? 0,
  };
}

/** The state's retry counters from ledger `l`; an absent count reads as zero. */
export function seedRetryCounts(l: {
  deadlineRetries: number;
  transportRetries?: number;
}): Required<RetryCounts> {
  return {
    deadlineRetries: l.deadlineRetries,
    transportRetries: l.transportRetries ?? 0,
  };
}

/** `deadline-retries <PR> --set bump|clear`. */
export async function deadlineRetries(
  store: StateStore,
  action: string,
): Promise<number> {
  return retryCount(store, action, "deadlineRetries", "deadline-retries");
}

/** `transport-retries <PR> --set bump|clear`. */
export async function transportRetries(
  store: StateStore,
  action: string,
): Promise<number> {
  return retryCount(store, action, "transportRetries", "transport-retries");
}

async function retryCount(
  store: StateStore,
  action: string,
  field: "deadlineRetries" | "transportRetries",
  command: string,
): Promise<number> {
  if (action !== "bump" && action !== "clear")
    return fail(2, `${command} requires --set bump|clear`);
  let count = 0;
  await store.update((s) => {
    const current =
      field === "deadlineRetries"
        ? (s.deadlineRetries ?? 0)
        : (s.transportRetries ?? 0);
    count = action === "bump" ? current + 1 : 0;
    return field === "deadlineRetries"
      ? { ...s, deadlineRetries: count }
      : { ...s, transportRetries: count };
  });
  printCliOut(count);
  return 0;
}
