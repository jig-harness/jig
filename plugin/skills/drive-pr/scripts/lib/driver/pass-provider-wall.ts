/** Read spent-credit evidence from the current provider pass while forwarding its output. */
import { StringDecoder } from "node:string_decoder";
import { classifyProviderRefusal } from "../../../../../shared/outbound/provider-refusal.ts";
import { currentMs } from "../../../../../shared/time.ts";
import type { QuotaBlock } from "../quota/types.ts";

const MAX_LINE_CHARS = 256 * 1024;

export function observeProviderWall(vendor: string) {
  let block: QuotaBlock | null = null;

  function read(line: string, stream: string): void {
    const at = currentMs();
    const refusal = classifyProviderRefusal(line, at, null, vendor);
    if (refusal?.class !== "too-costly") return;
    block = {
      vendor,
      window: refusal.class,
      observedAt: Temporal.Instant.fromEpochMilliseconds(at),
      resetAt: null,
      evidence: refusal.evidence,
      source: `the pass's ${stream}`,
    };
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
    finish(): QuotaBlock | null {
      output.stdout.finish();
      output.stderr.finish();
      return block;
    },
  };
}
