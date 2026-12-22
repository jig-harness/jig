import type { Receipt } from "../../../../packages/harness/src/gc/types.ts";
import { isRecord } from "../../../../plugin/shared/guards.ts";

/** A fixture that cannot be built, or a run whose output is not what the test reads. */
export class FixtureError extends Error {
  override name = "FixtureError";
}

const isReceipt = (value: unknown): value is Receipt =>
  isRecord(value) && Array.isArray(value.resources);

/** The receipt a `jig gc --json` run printed. */
export function receiptOf(stdout: { toString(): string }): Receipt {
  const value: unknown = JSON.parse(stdout.toString());
  if (!isReceipt(value)) throw new FixtureError("the run printed no receipt");
  return value;
}
