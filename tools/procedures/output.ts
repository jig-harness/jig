/**
 * What a check prints, as bytes within a bound and then as text. The streams
 * are read while the check runs, so a check that never stops printing is
 * noticed at the bound and not after the host's memory is gone.
 */
import { swallow } from "../../plugin/shared/errors.ts";
import { failed, ok, type Outcome } from "../../plugin/shared/outcome.ts";

/**
 * Ends diagnostics that went past their bound. What stands before it can end
 * inside a secret, whose rest was dropped, so whoever shows such a text masks
 * it through `sanitizeDiagnostic` (responses.ts), which reads this line.
 */
export const DROPPED =
  "\n[the rest of standard error was dropped at its bound]\n";

export interface BoundedOutput {
  /** The first bytes, at most the bound. */
  bytes: Uint8Array;
  /** Whether there were more. */
  exceeded: boolean;
  /** Whether reading broke off before the stream's end. */
  broken?: boolean;
}

/**
 * Read `stream` to its end and keep its first `limit` bytes. `onExceeded` is
 * called once, as soon as there are more; the rest is read and dropped, so the
 * writer never waits for a reader.
 */
export async function readBounded(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  onExceeded: () => void,
): Promise<BoundedOutput> {
  const kept = new Uint8Array(limit);
  let length = 0;
  let exceeded = false;
  let broken = false;
  try {
    for await (const chunk of stream) {
      const part = chunk.subarray(0, limit - length);
      kept.set(part, length);
      length += part.length;
      if (part.length < chunk.length && !exceeded) {
        exceeded = true;
        onExceeded();
      }
    }
  } catch (error) {
    // A killed check's stream may break too: whoever knows how the check ended decides.
    swallow(error, "a check's stream broke before its end");
    broken = true;
  }
  return { bytes: kept.slice(0, length), exceeded, ...(broken && { broken }) };
}

function decode(
  name: string,
  { bytes, exceeded }: BoundedOutput,
): Outcome<string, "check-failed"> {
  // Byte order marks stay: a reader that refuses them must see them.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    // A text cut at its bound may end inside a character, which is dropped
    // with the rest; one that ended by itself may not.
    return ok(decoder.decode(bytes, { stream: exceeded }));
  } catch (error) {
    return failed("check-failed", `the check's ${name} is not UTF-8`, error);
  }
}

/** Both texts as the check printed them, raw and untrusted; a text that is not UTF-8 fails the check. */
export function decodeOutput(
  stdout: BoundedOutput,
  stderr: BoundedOutput,
): Outcome<{ stdout: string; stderr: string }, "check-failed"> {
  // Asked only of a check that ended well: a prefix could read as a whole answer.
  if (stdout.broken || stderr.broken)
    return failed(
      "check-failed",
      "the check's output could not be read to its end",
    );
  const output = decode("standard output", stdout);
  if (!output.ok) return output;
  const diagnostics = decode("standard error", stderr);
  if (!diagnostics.ok) return diagnostics;
  return ok({
    stdout: output.value,
    stderr: stderr.exceeded ? diagnostics.value + DROPPED : diagnostics.value,
  });
}
