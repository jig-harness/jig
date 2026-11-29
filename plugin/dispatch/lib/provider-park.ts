/**
 * What a provider's refusal of an account does to the account, by its class
 * (design/outbound-calls.md § Model providers). Each is written as the
 * account's wall (`walls.ts`), which admission already reads, so no launch
 * starts on the account until it lifts:
 *
 * - **`rate-limited`** (a 429): the wall lifts at the reset the answer named,
 *   else after the library's shortest wait, and the launch is retried then
 *   without a person: no need is raised for the wait.
 * - **`too-costly`** (a 402, or a 429 that says the credit is spent): the
 *   account is parked until the next day boundary, in the cap's time zone
 *   (UTC for a flat-rate plan), or until a person removes the park after
 *   adding credit, and the tick shows one need for it (`creditNeeds`).
 * - **`unauthorized`** (a 401): the credential is refused, held as a refused
 *   credential reference is (`holdForCredential`): `wall_backoff` and the
 *   account's one sign-in need.
 *
 * A flat-rate account's window refusal is its wall in the same way, and it
 * reads no spend cap. Every other account of the same provider keeps
 * launching: a park belongs to the account, never to the provider or host.
 */
import { swallow } from "../../shared/errors.ts";
import { nextDayStartMs } from "../../shared/outbound/provider-money.ts";
import {
  type ProviderRefusal,
  refusalClearsAtMs,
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

/** When a refusal read at `observedMs` lets the account launch again. */
function parkEndsMs(
  refusal: Pick<ProviderRefusal, "class" | "resetAtMs">,
  observedMs: number,
  zone: string,
  wallBackoffMs: number,
): number {
  if (refusal.class === "too-costly") return nextDayStartMs(observedMs, zone);
  if (refusal.class === "unauthorized") return observedMs + wallBackoffMs;
  return refusalClearsAtMs(refusal, observedMs);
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
    observedMs?: number;
    root?: string;
  },
): boolean {
  const observedMs = options.observedMs ?? currentMs();
  const root = options.root ?? stateRoot();
  if (refusal.class === "unauthorized") {
    holdForCredential(
      {
        name: account.account,
        vendor: account.vendor,
        configDir: account.configDir,
      },
      refusal.evidence,
      options.wallBackoffMs,
      root,
    );
    return true;
  }
  const resetAt = isoFromMs(
    parkEndsMs(refusal, observedMs, options.zone, options.wallBackoffMs),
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
        cause: "account-startup",
        act: "Do",
        stage: "steer",
        repo: "host",
        target: `account ${account.name}`,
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
