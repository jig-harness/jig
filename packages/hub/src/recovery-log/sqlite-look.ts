// Scope: a look at a recovery log in a file and its copy that writes to neither.
import { connectBoth, isUnusable } from "./sqlite-file.ts";
import { faultOf, PairFault } from "./sqlite-place.ts";

/** Refuse a log and its copy unless both are whole and as the Hub left them, and
 * fit each other. This writes to neither: a copy that only lags still does. */
export function checkSqliteRecoveryLog(
  given: string,
  copyGiven: string | undefined,
) {
  const { log, copy } = connectBoth(given, copyGiven, true);
  try {
    for (const path of [log.path, ...(copy ? [copy.path] : [])])
      if (isUnusable(path)) throw new PairFault("log-invalid", path);
  } catch (error) {
    throw faultOf(error, given);
  } finally {
    copy?.close();
    log.close();
  }
}
