/** Read account refusals from the current provider pass while forwarding its output. */
import { StringDecoder } from "node:string_decoder";
import { openCodeModelResponded } from "../../../../../shared/agent-harness/opencode-events.ts";
import { classifyProviderRefusal } from "../../../../../shared/outbound/provider-refusal.ts";
import { currentMs } from "../../../../../shared/time.ts";
import type { QuotaBlock } from "../quota/types.ts";

const MAX_LINE_CHARS = 256 * 1024;

/**
 * The usage refusal that survives `next`: a spent credit outranks a rate
 * limit. One pass can report several (a spent credit on one request, then a
 * Go allowance limit on the next), and `planFor` sleeps for a rate limit but
 * stops for a spent credit. Letting the newer rate limit replace the credit
 * refusal would retry an account whose credit is gone. Between two refusals of
 * the same class the newest wins, since only its reset can be current.
 */
function newerUsageRefusal(
  current: QuotaBlock | null,
  next: QuotaBlock,
): QuotaBlock {
  return current?.window === "too-costly" && next.window === "rate-limited"
    ? current
    : next;
}

export function observeProviderWall(vendor: string) {
  let usageBlock: QuotaBlock | null = null;
  let startupAuthBlock: QuotaBlock | null = null;
  let modelResponded = false;

  function read(line: string, stream: string): void {
    if (vendor === "opencode" && !modelResponded)
      modelResponded = openCodeModelResponded(line);
    const at = currentMs();
    const refusal = classifyProviderRefusal(line, at, null, vendor);
    if (refusal === null) return;
    // Other harnesses already check startup credentials in their transcripts.
    if (
      refusal.class === "unauthorized" &&
      (vendor !== "opencode" || modelResponded)
    )
      return;
    const block: QuotaBlock = {
      vendor,
      window: refusal.class,
      observedAt: Temporal.Instant.fromEpochMilliseconds(at),
      resetAt:
        refusal.resetAtMs === null
          ? null
          : Temporal.Instant.fromEpochMilliseconds(
              Math.ceil(refusal.resetAtMs),
            ),
      evidence: refusal.evidence,
      source: `the pass's ${stream}`,
    };
    if (refusal.class === "unauthorized")
      startupAuthBlock = { ...block, atStartup: true };
    else usageBlock = newerUsageRefusal(usageBlock, block);
  }

  function observeStream(stream: string) {
    const decoder = new StringDecoder("utf8");
    // Discard an oversized line through its newline so a suffix cannot be
    // mistaken for a harness error at the beginning of a new line.
    let pending: string | null = "";
    return {
      write(bytes: Buffer) {
        const lines = decoder.write(bytes).split("\n");
        for (const [index, line] of lines.entries()) {
          pending =
            pending !== null && pending.length + line.length <= MAX_LINE_CHARS
              ? pending + line
              : null;
          if (index === lines.length - 1) break;
          if (pending !== null) read(pending, stream);
          pending = "";
        }
      },
      finish() {
        const trailing = decoder.end();
        if (
          pending !== null &&
          pending.length + trailing.length <= MAX_LINE_CHARS
        )
          read(pending + trailing, stream);
      },
    };
  }

  const output = {
    stdout: observeStream("standard output"),
    stderr: observeStream("standard error"),
  };
  return {
    observe(stream: keyof typeof output, bytes: Buffer) {
      output[stream].write(bytes);
    },
    /**
     * The wall that explains the pass's end, or `null`. A pass that exited
     * successfully recovered from any refusal it printed on the way: the round
     * or repair it ran did its work, so no wall is reported for it. Only a
     * failed pass's refusal is evidence of the stop's cause.
     */
    finish(succeeded: boolean): QuotaBlock | null {
      output.stdout.finish();
      output.stderr.finish();
      if (succeeded) return null;
      return usageBlock ?? (modelResponded ? null : startupAuthBlock);
    },
  };
}
