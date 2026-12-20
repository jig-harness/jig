/**
 * What this host shows of a running ledger's driver: whether its run ended,
 * still runs, or cannot be told. `drive.ts` reads it before it refuses a
 * start beside another clone's driver. Only the host
 * the driver ran on can tell, so a ledger whose clone names another host,
 * or names no run, is never shown gone. On this host the answer is
 * `driver-presence.ts`'s, read-only, from the clone the ledger names: the run
 * is gone only on the evidence recovery accepts, and a run it cannot show
 * ended is never taken for one. A live driver holding the pull request's lock
 * for the run the ledger names, read from the drive database without a
 * subprocess, is alive without asking.
 */
import { driveScript, scriptArgv } from "../scripts.ts";
import { failureText } from "../../../../../../../plugin/shared/failure-text.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import {
  helperTimeoutSeconds,
  run,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import { hostLabel } from "../state/clone-id.ts";
import type { Ledger } from "../state/ledger.ts";
import { liveHostDrivers } from "./host-drivers.ts";

/** Whether this host shows a running ledger's driver gone, and what it showed. */
export interface DriverPresence {
  gone: boolean;
  /** Set when this host shows the driver still running. */
  alive?: true;
  /** Set when this host shows the driver ended keeping its locks, since a pass may still act. */
  retained?: true;
  why: string;
}

const PRESENCE = driveScript("driver-presence");

/** What this host shows of the driver PR `pr`'s running ledger names. */
export async function driverPresence(
  pr: number,
  ledger: Ledger,
): Promise<DriverPresence> {
  const { clone, started } = ledger.driver;
  const at = clone.lastIndexOf("@");
  const key = at < 0 ? "" : clone.slice(0, at);
  if (at < 0 || clone.slice(at + 1) !== hostLabel())
    return {
      gone: false,
      why: `its driver's clone (${clone}) is not on this host, whose process table cannot show that driver's run ended`,
    };
  if (started === undefined || started === "")
    return {
      gone: false,
      why: "its ledger names no run of its driver for this host to look for",
    };
  const live = liveHostDrivers();
  const holder = live.ok
    ? live.value.find(
        (d) => d.clone === key && d.pr === pr && d.since === started,
      )
    : undefined;
  if (holder !== undefined)
    return {
      gone: false,
      alive: true,
      why: `its driver (pid ${holder.pid}) still holds the pull request's lock`,
    };
  const result = await run(scriptArgv(PRESENCE, [String(pr), key, started]), {
    stderr: "pipe",
    timeoutSec: helperTimeoutSeconds(),
  });
  const said = answerOf(result);
  if ("unread" in said)
    return {
      gone: false,
      why: `this host could not show whether its driver's run ended (driver-presence.ts ${said.unread})`,
    };
  return {
    gone: said.verdict === "gone",
    ...(said.verdict === "present" ? { alive: true as const } : {}),
    ...(said.verdict === "retained" ? { retained: true as const } : {}),
    why: said.why,
  };
}

/** The helper's verdict, or what it did instead of printing one. */
function answerOf(result: {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}): { verdict: string; why: string } | { unread: string } {
  if (result.timedOut)
    return { unread: `did not answer within ${helperTimeoutSeconds()}s` };
  if (result.code !== 0) {
    const first = result.stderr.trim().split("\n")[0] ?? "";
    return {
      unread: `exited ${result.code}${first === "" ? "" : `: ${first}`}`,
    };
  }
  let v: unknown;
  try {
    v = JSON.parse(result.stdout);
  } catch (error) {
    return { unread: `printed no verdict: ${failureText(error)}` };
  }
  return isRecord(v) &&
    typeof v.verdict === "string" &&
    typeof v.why === "string"
    ? { verdict: v.verdict, why: v.why }
    : { unread: "printed an answer without a verdict and a reason" };
}
