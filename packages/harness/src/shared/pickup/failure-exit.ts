import { isRateLimited } from "../../../../../plugin/shared/outbound/budget.ts";
import {
  EXIT_OF_CLASS,
  failureOf,
  OutboundError,
} from "../../../../../plugin/shared/outbound/failure.ts";
import { currentMs, isoFromMs } from "../../../../../plugin/shared/time.ts";

/** The exit code and the error line of a failure: by its class when a call to the tracker failed, else 1. */
export function failureExit(error: unknown): { code: number; line: string } {
  const failure =
    isRateLimited(error) || error instanceof OutboundError
      ? failureOf(error)
      : null;
  if (failure?.code === "rate-limited")
    return {
      code: EXIT_OF_CLASS["rate-limited"],
      line: `RATE-LIMITED until ${isoFromMs(failure.until ?? currentMs())}: ${failure.reason}`,
    };
  if (failure !== null) {
    const lost =
      failure.sent === true ? " (the request may have been applied)" : "";
    return {
      code: EXIT_OF_CLASS[failure.code],
      line: `${failure.code.toUpperCase()}: ${failure.reason}${lost}`,
    };
  }
  return {
    code: 1,
    line: `ERROR: ${error instanceof Error ? error.message : String(error)}`,
  };
}
