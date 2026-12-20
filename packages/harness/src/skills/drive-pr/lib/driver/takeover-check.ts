import { readConfig } from "../../../../../../../plugin/shared/consumer.ts";
import { currentMs } from "../../../../../../../plugin/shared/time.ts";
import {
  optionalPollPacing,
  readStatusPolling,
} from "../status/poll-pacing.ts";
import { newerClaim } from "../state/ledger.ts";
import {
  AUTHOR_PERMISSION_UNREAD,
  readCompleteLedgerSnapshot,
  readLedgerSnapshot,
} from "../state/ledger-forge.ts";
import { recordProbeStop } from "../status/probe-stop.ts";
import { DRIVE_EXIT } from "../status/terminal-states.ts";
import { driverRuntime } from "./runtime.ts";
import {
  LEDGER_DRIVER_ENV,
  ledgerDriverFromEnv,
} from "../state/ledger-mirror.ts";
import { TAKEN_OVER_EXIT } from "./settings.ts";

const TAKEOVER_POLL_MS = 60_000;

/** A listing the check could not use, and why. */
type Unread = { unread: string; expected?: boolean };

/** The probe state of a drive held because a claim's author could not be verified. */
export const TAKEOVER_AUTHORITY_UNREADABLE = "TAKEOVER_AUTHORITY_UNREADABLE";

async function checkForNewerClaim(
  pr: string,
  readSnapshot = readLedgerSnapshot,
): Promise<number | null | Unread> {
  const driver = ledgerDriverFromEnv();
  if (driver === null)
    return { unread: "this driver writes no ledger", expected: true };
  if (driver.floor === null)
    return { unread: "this driver has no ledger floor", expected: true };
  const snapshot = await readSnapshot(pr, driver.login);
  if (typeof snapshot === "string") return { unread: snapshot };
  const claim = newerClaim(
    snapshot.claims,
    driver.floor,
    driver.clone,
    driver.claim,
  );
  if (claim === null) return null;
  console.error(
    `drive.ts: taken over. Another clone (${claim.claim.actor}) claimed PR #${pr}'s drive in comment ${claim.id}, which beats this driver's own position (${driver.claim === null ? driver.floor : `its claim ${driver.claim.id}`}); stopping without another pass. That clone drives now.`,
  );
  // This driver no longer writes the ledger: it is the successor's.
  delete process.env[LEDGER_DRIVER_ENV];
  return TAKEN_OVER_EXIT;
}

/**
 * Read fresh before a pass is dispatched or after a ledger renewal. A claim
 * or ledger whose author's repository permission could not be read may be a
 * successor's: before a pass (`beforePass`) the drive stops rather than run
 * beside it, with a read-failure stop the line may re-drive, since nothing
 * was dispatched. A renewal inside a wait keeps waiting, and the next guard
 * before a pass reads again.
 */
export async function standDownOnNewerClaim(
  pr: string,
  opts: { beforePass?: boolean } = {},
): Promise<number | null> {
  const result = await checkForNewerClaim(pr);
  if (typeof result !== "object" || result === null) return result;
  if (
    opts.beforePass !== true ||
    !result.unread.startsWith(AUTHOR_PERMISSION_UNREAD)
  )
    return null;
  const code = DRIVE_EXIT.INDETERMINATE;
  const reason = `PR #${pr}'s takeover claims could not be checked before a pass: ${result.unread}`;
  driverRuntime.stopProbe = recordProbeStop(code, {
    state: TAKEOVER_AUTHORITY_UNREADABLE,
    reason,
    failure: "read",
    retrySafe: true,
  });
  console.error(
    `drive.ts: ${reason}; stopping before the pass, since an unverified claim may be another clone's takeover. Re-arm once the permission reads.`,
  );
  return code;
}

/**
 * Pace successful round-boundary reads for this drive only. A rejected read
 * is retried at the next checkpoint, and its reason is logged once per run
 * of rejections for that reason, so a drive that keeps retrying shows why.
 */
export function roundBoundaryTakeoverCheck(
  pr: string,
  now = () => performance.now(),
  deferPoll = optionalPollPacing(
    readStatusPolling(readConfig()),
    "drive takeover",
  ),
): () => Promise<number | null> {
  let dueAt = Number.NEGATIVE_INFINITY;
  let rejected: string | null = null;
  let lastReadAt: number | undefined;
  return async () => {
    const startedAt = now();
    if (startedAt < dueAt) return null;
    if (lastReadAt !== undefined && deferPoll(lastReadAt, TAKEOVER_POLL_MS))
      return null;
    const wallStartedAt = currentMs();
    const result = await checkForNewerClaim(pr, readCompleteLedgerSnapshot);
    if (typeof result === "object" && result !== null) {
      // A lapse must be retried at the next boundary. Before a pass or
      // ledger write, the separate fresh guards still apply.
      if (result.unread !== rejected && !result.expected)
        console.error(
          `drive.ts: the round-boundary takeover check rejected PR #${pr}'s ledger listing: ${result.unread}; it reads the listing again at each round checkpoint until one reads.`,
        );
      rejected = result.unread;
      lastReadAt = undefined;
      dueAt = Number.NEGATIVE_INFINITY;
      return null;
    }
    rejected = null;
    lastReadAt = result === null ? wallStartedAt : undefined;
    dueAt =
      result === null ? startedAt + TAKEOVER_POLL_MS : Number.NEGATIVE_INFINITY;
    return result;
  };
}
