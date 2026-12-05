/**
 * The account's wall a drive that stopped on one (`drive.ts`'s exit `16`)
 * leaves, written by the launch's wrapper before it publishes the exit, from
 * the quota park the drive recorded in its state:
 *
 * - a usage-limit wall lifts at the reset the drive recorded while it is
 *   still ahead, else after `wall_backoff` from the stop;
 * - on a provider account, a park the drive's quota reader classed as a
 *   provider's refusal (`rate-limited`, `too-costly`, `unauthorized`, its
 *   `window`) parks the account by that class (`provider-park.ts`), never as
 *   an unknown wall held for `wall_backoff`;
 * - on a subscription account, a park the drive's reader classed as a
 *   refused sign-in (`unauthorized`) walls the account for `wall_backoff`
 *   and records the account's sign-in problem, the one need that asks a
 *   person to sign it in again, retired once the account is seen working.
 */
import { resolve } from "node:path";
import { swallow } from "../../shared/errors.ts";
import { run } from "../../shared/proc.ts";
import type { ProviderRefusalClass } from "../../shared/outbound/provider-refusal.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { driveState } from "../../skills/drive-pr/scripts/lib/driver/paths.ts";
import { launchOf } from "../../shared/launched-session.ts";
import { readRecord, isDrive, type LaunchRecord } from "./launches.ts";
import { recordAccountStartupProblem } from "./account-startup.ts";
import { forgetClaudeSignIn } from "./claude-sign-in.ts";
import { readMachineConfig } from "./machine-config.ts";
import { parkForRefusal, parkZone } from "./provider-park.ts";
import type { RefusalEnd } from "./provider-pass-end.ts";
import { accountWall, writeWall } from "./walls.ts";

const BUNFIG = resolve(import.meta.dir, "../bunfig.toml");

/** What the wall reads of the drive's park: its reset and the window or class the drive's reader gave it. */
interface Park {
  resetAt: string | null;
  window: string | null;
}

const REFUSAL_CLASSES: readonly string[] = [
  "rate-limited",
  "too-costly",
  "unauthorized",
];

/** The drive state's quota park, read under the same trusted startup as the drive: the state script runs in the consumer's workspace. */
async function parkOf(pr: number): Promise<Park | null> {
  const done = await run(
    [
      process.execPath,
      "--no-env-file",
      `--config=${BUNFIG}`,
      driveState,
      "get",
      String(pr),
    ],
    { stderr: "pipe", timeoutSec: 120 },
  );
  if (done.code !== 0) return null;
  try {
    const state: unknown = JSON.parse(done.stdout);
    const park = (
      state as { quotaPark?: { resetAt?: unknown; window?: unknown } } | null
    )?.quotaPark;
    if (park === undefined || park === null) return null;
    return {
      resetAt: typeof park.resetAt === "string" ? park.resetAt : null,
      window: typeof park.window === "string" ? park.window : null,
    };
  } catch (error) {
    swallow(error, "drive-state.ts get printed no JSON");
    return null;
  }
}

/** The provider's refusal class a drive's park names; `null` for a usage-limit park or a subscription account's launch. */
function refusalClass(
  record: LaunchRecord,
  park: Park | null,
): ProviderRefusalClass | null {
  const window = park?.window ?? null;
  return record.provider !== undefined &&
    window !== null &&
    REFUSAL_CLASSES.includes(window)
    ? (window as ProviderRefusalClass)
    : null;
}

/** The time zone of the account's day and whether it is a flat-rate plan, from the machine file. */
function accountTerms(record: LaunchRecord): {
  zone: string;
  flatRate: boolean;
} {
  const read = readMachineConfig();
  const account = read.ok
    ? read.value?.accounts.find((a) => a.name === record.account)
    : undefined;
  return {
    zone: parkZone(account),
    flatRate: account?.provider?.billing === "flat-rate",
  };
}

/** Park a provider account by the class its drive's park names: whether the park was written, `null` when the park names no class. */
function parkedByClass(
  record: LaunchRecord & { pr: number },
  park: Park | null,
  now: number,
): boolean | null {
  const refusal = refusalClass(record, park);
  if (refusal === null) return null;
  const reset = park?.resetAt == null ? Number.NaN : parseMs(park.resetAt);
  const parked = parkForRefusal(
    record,
    {
      class: refusal,
      resetAtMs: reset > now ? reset : null,
      evidence: `the drive of PR #${record.pr}: the provider refused its pass (${refusal})`,
    },
    {
      ...accountTerms(record),
      wallBackoffMs: record.wallBackoffMs,
      observedMs: now,
    },
  );
  if (parked)
    console.error(
      `jig dispatch run: ${record.account} is parked as ${refusal}`,
    );
  return parked;
}

/**
 * Record a subscription account's refused sign-in, which its drive's park
 * names (`unauthorized`), as the account's sign-in problem: whether it was
 * one. A provider account's refusal is parked by class instead.
 */
export function recordSignInRefusal(
  record: Pick<LaunchRecord, "vendor" | "configDir"> & { provider?: unknown },
  park: { window: string | null } | null,
  now: number,
  root?: string,
): boolean {
  if (record.provider !== undefined || park?.window !== "unauthorized")
    return false;
  // The account's wall is written first; a need the state store cannot
  // take is reported and leaves the wall standing.
  try {
    recordAccountStartupProblem(
      { vendor: record.vendor, configDir: record.configDir },
      "sign-in",
      isoFromMs(now),
      root,
    );
  } catch (error) {
    swallow(
      error,
      `the sign-in need of ${record.vendor} could not be recorded`,
    );
  }
  // The cached sign-in probe goes with it: a successful probe is reused for
  // ten minutes (`claude-sign-in.ts`), and one taken before this refusal
  // would let `prelaunchSignIn` admit the next launch over the wall this
  // refusal just wrote, once the wall's backoff has expired inside that
  // window. `pass-startup.ts` drops the same cache for the same refusal on
  // its own path; a failure here is reported and leaves the wall standing.
  try {
    forgetClaudeSignIn(record.configDir, root);
  } catch (error) {
    swallow(error, "the cached sign-in probe could not be dropped");
  }
  return true;
}

async function writeAccountWall(
  record: LaunchRecord & { pr: number },
): Promise<RefusalEnd> {
  const now = currentMs();
  const park = await parkOf(record.pr);
  const parked = parkedByClass(record, park, now);
  if (parked !== null) return { refused: true, parked };
  const signIn =
    record.provider === undefined && park?.window === "unauthorized";
  const recorded = park?.resetAt ?? null;
  const reset = recorded !== null && parseMs(recorded) > now ? recorded : null;
  const path = writeWall({
    account: record.account,
    vendor: record.vendor,
    configDir: record.configDir,
    resetAt: reset ?? isoFromMs(now + record.wallBackoffMs),
    source: signIn
      ? `the drive of PR #${record.pr}: the account's sign-in was refused; wall_backoff from ${isoFromMs(now)}`
      : reset === null
        ? `no reset recorded; wall_backoff from ${isoFromMs(now)}`
        : `the drive's quota park on PR #${record.pr}`,
  });
  console.error(`jig dispatch run: ${record.account} is walled (${path})`);
  if (signIn) recordSignInRefusal(record, park, now);
  return { refused: false, parked: true };
}

/** Whether the drive's wall was recorded and whether it named a provider refusal. */
export async function tryWriteWall(
  record: LaunchRecord & { pr: number },
): Promise<RefusalEnd> {
  try {
    return await writeAccountWall(record);
  } catch (error) {
    swallow(error, `the wall of ${record.account} could not be recorded`);
    return { refused: false, parked: false };
  }
}

/** A dispatched re-arm may bill the same provider account once its host park lifts. */
export function providerDriveAccountAvailable(
  pr: number,
  identity: string,
  nowMs: number,
  launch = launchOf(process.env),
  root?: string,
): boolean {
  if (launch === null) return false;
  try {
    const record = readRecord(launch, root);
    return (
      record !== null &&
      isDrive(record) &&
      record.pr === pr &&
      record.provider?.identity === identity &&
      accountWall(
        {
          name: record.account,
          vendor: record.vendor,
          configDir: record.configDir,
        },
        nowMs,
        root,
      ) === null
    );
  } catch (error) {
    swallow(error, "provider account availability could not be established");
    return false;
  }
}
