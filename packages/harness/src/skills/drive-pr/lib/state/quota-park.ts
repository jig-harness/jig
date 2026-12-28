/**
 * `drive-state.ts quota-park`: record the quota wall a drive parked on, and
 * the hashed account it belongs to, without stamping progress (parking is
 * progress's opposite; the next genuine progress event clears it).
 */
import {
  cliScopeSignal,
  ExitError,
  fail,
  sleep,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import { existsSync, writeFileSync } from "node:fs";
import { isAccountHash } from "../identity.ts";
import type { StateStore } from "./store.ts";
import {
  currentIso,
  currentMs,
  parseMs,
} from "../../../../../../../plugin/shared/time.ts";

export interface QuotaParkArgs {
  vendor: string;
  window: string;
  /** `''` when the reset is unknown. */
  resetAt: string;
  /** `''` when the account is unknown. */
  account: string;
}

export async function quotaPark(
  store: StateStore,
  a: QuotaParkArgs,
): Promise<number> {
  if (a.vendor === "") fail(2, "quota-park requires --vendor V");
  if (/[\n\r]/.test(a.vendor)) {
    fail(2, "quota-park: --vendor must not contain a newline");
  }
  if (a.window === "") fail(2, "quota-park requires --window W");
  if (/[\n\r]/.test(a.window)) {
    fail(2, "quota-park: --window must not contain a newline");
  }
  if (a.account !== "" && !isAccountHash(a.account))
    fail(
      2,
      `quota-park: --account must be an account hash (got '${a.account}')`,
    );
  if (a.resetAt !== "" && !Number.isFinite(parseMs(a.resetAt))) {
    fail(
      2,
      `quota-park: --reset-at must be an ISO 8601 time (got '${a.resetAt}')`,
    );
  }
  await holdQuotaParkForTest();
  await store.update((s) => ({
    ...s,
    quotaPark: {
      vendor: a.vendor,
      window: a.window,
      resetAt: a.resetAt === "" ? null : a.resetAt,
      at: currentIso(),
      ...(a.account === "" ? {} : { account: a.account }),
    },
  }));
  return 0;
}

async function holdQuotaParkForTest(): Promise<void> {
  // Test-only handshake, unset (no-op) by default: signal that this write is
  // about to run, then hold it until the test has published a takeover and
  // the driver's heartbeat has observed it. A fixed delay would let a slow
  // reader publish the takeover only after this write had already landed.
  const holdSignal = process.env.DRIVE_PR_QUOTA_PARK_TEST_SIGNAL ?? "";
  const holdRelease = process.env.DRIVE_PR_QUOTA_PARK_TEST_RELEASE ?? "";
  if (holdSignal === "" && holdRelease === "") return;
  if (holdSignal === "" || holdRelease === "")
    fail(
      2,
      "quota-park: DRIVE_PR_QUOTA_PARK_TEST_SIGNAL and DRIVE_PR_QUOTA_PARK_TEST_RELEASE must be set together",
    );
  writeFileSync(holdSignal, "");
  const signal = cliScopeSignal();
  const deadline = currentMs() + 60_000;
  while (!existsSync(holdRelease)) {
    if (signal?.aborted) throw new ExitError(124);
    if (currentMs() >= deadline)
      fail(1, "quota-park: timed out waiting for the test release signal");
    await sleep(0.01, signal ?? undefined);
  }
}
