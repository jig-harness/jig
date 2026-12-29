/**
 * What a provider's refusal of an account does to the account, by its class
 * (design/outbound-calls.md § Model providers). Each is written as the
 * account's wall (`walls.ts`), which admission already reads, so no launch
 * starts on the account until it lifts:
 *
 * - **`rate-limited`** (a 429): the wall lifts at the reset the answer named,
 *   however far out (to 8 days); with none named, a pay-per-token account
 *   waits the library's minute, doubled for each rate limit in a row up to an
 *   hour, and a flat-rate plan waits `wall_backoff`. The launch is retried
 *   then without a person: no need is raised for the wait.
 * - **`too-costly`** (a 402, or a 429 that says the credit is spent): the
 *   account is parked until the next day boundary, in the cap's time zone
 *   (UTC for a flat-rate plan), or until a person removes the park after
 *   adding credit, and the tick shows one need for it (`creditNeeds`).
 * - **`unauthorized`** (a 401): the provider refused the credential
 *   (`holdForCredential`), so the account waits for `wall_backoff` and
 *   shows one refused-credential need.
 *
 * A flat-rate account's window refusal is its wall in the same way, and it
 * reads no spend cap. Every other account of the same provider keeps
 * launching: a park belongs to the account, never to the provider or host.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { nextDayStartMs } from "../../shared/outbound/provider-money.ts";
import {
  PROVIDER_RETRY_MS,
  type ProviderRefusal,
} from "../../shared/outbound/provider-refusal.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import type { LineNeed } from "./dashboard-contract.ts";
import type { MachineAccount } from "./machine-config.ts";
import { holdForCredential } from "./provider-credential.ts";
import { accountWall, writeWall } from "./walls.ts";

/** The account a refusal walls: what a launch record keeps of it. */
export interface ParkedAccount {
  account: string;
  vendor: string;
  configDir: string;
}

/** The day's time zone a provider account's park ends in: its cap's, else UTC. */
export function parkZone(
  account: Pick<MachineAccount, "provider"> | undefined,
): string {
  return account?.provider?.spendCap?.timezone ?? "UTC";
}

/** The longest wait the repeats of a rate limit with no named reset grow to. */
const LONGEST_REPEAT_WAIT_MS = 3_600_000;

/** The file beside an account's walls counting its rate limits in a row with no named reset; not a wall (`walls.ts` reads only `.json`). */
function streakPath(account: string, root: string): string {
  return join(root, "walls", account, "rate-limit-streak");
}

/**
 * The wait of a rate limit whose answer named no reset, on a pay-per-token
 * account: the library's minute, doubled for each one in a row (one that
 * follows the last within an hour of its end), up to an hour.
 */
function repeatWaitMs(
  account: string,
  observedMs: number,
  root: string,
): number {
  const path = streakPath(account, root);
  const prior = priorStreak(path, account);
  const count =
    prior !== null && observedMs - prior.untilMs <= LONGEST_REPEAT_WAIT_MS
      ? Math.min(prior.count + 1, 32)
      : 1;
  const waitMs = Math.min(
    PROVIDER_RETRY_MS * 2 ** (count - 1),
    LONGEST_REPEAT_WAIT_MS,
  );
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(
      path,
      `${JSON.stringify({ count, untilMs: observedMs + waitMs })}\n`,
      { mode: 0o600 },
    );
  } catch (error) {
    swallow(error, `the rate-limit streak of ${account} was not kept`);
  }
  return waitMs;
}

/** The account's last rate limits in a row with no named reset: how many, and when the last one's wait ended; `null` when none is kept. */
function priorStreak(
  path: string,
  account: string,
): { count: number; untilMs: number } | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      swallow(error, `the rate-limit streak of ${account} was not read`);
    return null;
  }
  return isMapping(value) &&
    typeof value.count === "number" &&
    typeof value.untilMs === "number"
    ? { count: value.count, untilMs: value.untilMs }
    : null;
}

/** When a refusal read at `observedMs` lets the account launch again. */
function parkEndsMs(
  account: string,
  refusal: Pick<ProviderRefusal, "class" | "resetAtMs">,
  observedMs: number,
  options: {
    zone: string;
    wallBackoffMs: number;
    flatRate: boolean;
    root: string;
  },
): number {
  if (refusal.class === "too-costly")
    return nextDayStartMs(observedMs, options.zone);
  if (refusal.class === "unauthorized")
    return observedMs + options.wallBackoffMs;
  if (refusal.resetAtMs !== null) return refusal.resetAtMs;
  // A flat-rate plan's window refusal with no named reset is its usage wall: `wall_backoff`.
  if (options.flatRate) return observedMs + options.wallBackoffMs;
  return observedMs + repeatWaitMs(account, observedMs, options.root);
}

/**
 * Wall `account` for `refusal`, read at `observedMs`: until its reset, the
 * next day, or `wall_backoff` with the account's sign-in need, by class.
 * Returns whether the wall was written.
 */
export function parkForRefusal(
  account: ParkedAccount,
  refusal: Pick<ProviderRefusal, "class" | "resetAtMs" | "evidence">,
  options: {
    zone: string;
    wallBackoffMs: number;
    /** The account is a flat-rate plan, whose window refusal with no named reset waits `wall_backoff`. */
    flatRate?: boolean;
    observedMs?: number;
    root?: string;
  },
): boolean {
  const observedMs = options.observedMs ?? currentMs();
  const root = options.root ?? stateRoot();
  if (refusal.class === "unauthorized") {
    return holdForCredential(
      {
        name: account.account,
        vendor: account.vendor,
        configDir: account.configDir,
      },
      refusal.evidence,
      options.wallBackoffMs,
      root,
      observedMs,
    );
  }
  const resetAt = isoFromMs(
    parkEndsMs(account.account, refusal, observedMs, {
      zone: options.zone,
      wallBackoffMs: options.wallBackoffMs,
      flatRate: options.flatRate === true,
      root,
    }),
  );
  try {
    writeWall(
      {
        account: account.account,
        vendor: account.vendor,
        configDir: account.configDir,
        resetAt,
        refusal: refusal.class,
        since: isoFromMs(observedMs),
        source:
          refusal.class === "too-costly"
            ? `${refusal.evidence}: parked until the next day in ${options.zone}, or until a person removes this park`
            : `${refusal.evidence}: retried at ${resetAt}`,
      },
      root,
    );
    return true;
  } catch (error) {
    swallow(error, `the park of ${account.account} could not be recorded`);
    return false;
  }
}

/** One need per provider account a provider refused as too costly, while its park stands. */
export function creditNeeds(
  accounts: readonly MachineAccount[],
  nowMs = currentMs(),
  root = stateRoot(),
): LineNeed[] {
  return accounts.flatMap((account): LineNeed[] => {
    if (account.provider === undefined) return [];
    let wall: ReturnType<typeof accountWall>;
    try {
      wall = accountWall(account, nowMs, root);
    } catch (error) {
      swallow(error, `the park of ${account.name} was not read`);
      return [];
    }
    if (wall?.refusal !== "too-costly") return [];
    return [
      {
        cause: "account-credit",
        act: "Do",
        stage: "steer",
        repo: "host",
        target: `credit of account ${account.name}`,
        pr: null,
        item: null,
        url: null,
        title: null,
        since: wall.since ?? isoFromMs(nowMs),
        reason: `The provider refused the provider account ${account.name} as too costly (its credit is spent), so no pass starts on it until ${wall.resetAt}, the next day boundary. Add credit with the provider, then remove its park under the dispatch state's walls/ to start passes sooner.`,
        decisions: [],
        notified: null,
        workspaces: [],
      },
    ];
  });
}
