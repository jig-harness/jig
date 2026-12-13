import { SOURCE_STATE_REFUSAL } from "../../shared/records/source.ts";
import { STEWARD_INSTALLATION_FAILURE } from "./steward-runtime.ts";
import { maskCredentials } from "../../shared/credentials.ts";

/** The most output a durable digest keeps per pass. */
export const DURABLE_OUTPUT_LIMIT = 2000;

/**
 * The classified summary a durable digest may keep: credential-shaped
 * values, email addresses and long opaque strings are replaced, and only the
 * last `DURABLE_OUTPUT_LIMIT` characters remain. Redaction runs before the cut so
 * a secret split by it cannot survive.
 */
function durableSummarySource(text: string): string {
  return maskCredentials(text, "[redacted]")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(
      /\b(?=[A-Za-z_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{40,}={0,2}/g,
      "[redacted]",
    );
}

export function durableSummary(text: string): string {
  return durableSummarySource(text).slice(-DURABLE_OUTPUT_LIMIT);
}

/** Whether `durableSummary` cut the end it was asked to keep: the capture held more. */
export function durableSummaryCut(text: string): boolean {
  return durableSummarySource(text).length > DURABLE_OUTPUT_LIMIT;
}

/** Bounded pass output is diagnostic data; it never authorizes a recovery. */
export function passOutput(
  ran: { output?: string; said?: string },
  result: string | null,
  token: string,
): { said?: string; context?: string } {
  const redact = (text: string) =>
    token === "" ? text : text.split(token).join("[launch token]");
  const context = redact(ran.output ?? "").slice(-8000);
  const said = result === "done" ? "" : redact(ran.said?.trim() ?? "");
  return {
    ...(said === "" ? {} : { said }),
    ...(context.trim() === "" ? {} : { context }),
  };
}

/** Whether a pass's output carries its vendor's usage-limit notice on a line of its own. */
export function reportsUsageLimit(output: string): boolean {
  return /^\s*you(?:'|’)ve hit your (?:session |weekly |usage )?limit\s*·\s*resets[^\r\n]+$/im.test(
    output,
  );
}

/** Whether a pass's output carries its vendor's overload error on a line of its own. */
export function reportsVendorOverload(output: string): boolean {
  return /^\s*(?:API Error:\s*529\b|\{\s*"type"\s*:\s*"error"\s*,\s*"error"\s*:\s*\{\s*"type"\s*:\s*"overloaded_error")/im.test(
    output,
  );
}

/** Whether a pass's output carries a development-state refusal of the live state. */
export function reportsSourceStateRefusal(output: string): boolean {
  return output.includes(SOURCE_STATE_REFUSAL);
}

/** Closed descriptions keep untrusted output out of the outcome log's reason. */
export function stewardNoSubmitCause(output: string): string {
  if (
    output.includes(
      "This skill can only be invoked by Claude, not directly by users",
    )
  )
    return "output reports a refused skill invocation";
  if (reportsSourceStateRefusal(output))
    return "output reports a development-state refusal of the live state";
  if (reportsUsageLimit(output)) return "output reports a vendor usage limit";
  if (reportsStewardInstallationFailure(output))
    return "output reports missing installed runtime configuration";
  if (reportsVendorOverload(output))
    return "output reports a vendor overload error";
  return output.trim() === ""
    ? "unknown; no output was retained"
    : "unknown; inspect the retained output tail";
}

/** A host preparation failure or the historical Bun error in the stage output. */
export function reportsStewardInstallationFailure(output: string): boolean {
  return (
    output.startsWith(STEWARD_INSTALLATION_FAILURE) ||
    (/bunfig\.toml/.test(output) &&
      /ENOENT|Cannot find config file|no such file/i.test(output))
  );
}
