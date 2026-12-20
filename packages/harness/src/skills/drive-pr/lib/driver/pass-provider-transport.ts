/** Read confirmed transient provider transport resets from the current pass while forwarding its output. */
import { classifyProviderRefusal } from "../../../../../../../plugin/shared/outbound/provider-refusal.ts";
import {
  classifyProviderTransportReset,
  type ProviderTransportReset,
} from "../../../../../../../plugin/shared/outbound/provider-transport.ts";
import { currentMs } from "../../../../../../../plugin/shared/time.ts";
import { observeLines } from "./pass-output-lines.ts";

/**
 * Observe one pass's output for a confirmed transient provider transport
 * reset. The pass's account refusal (`classifyProviderRefusal`) outranks any
 * transport reset in the same output: an account wall explains the stop first.
 * A pass that exited successfully recovered from any reset it printed, so no
 * reset is reported for it.
 */
export function observeProviderTransport(harnessName?: string) {
  let reset: ProviderTransportReset | null = null;
  let refused = false;

  function read(line: string): void {
    const at = currentMs();
    if (classifyProviderRefusal(line, at, null, harnessName) !== null)
      refused = true;
    if (reset === null)
      reset = classifyProviderTransportReset(line, at, harnessName);
  }

  function observeStream() {
    return observeLines(read);
  }

  const output = {
    stdout: observeStream(),
    stderr: observeStream(),
  };
  return {
    observe(stream: keyof typeof output, bytes: Buffer) {
      output[stream].write(bytes);
    },
    finish(succeeded: boolean): ProviderTransportReset | null {
      output.stdout.finish();
      output.stderr.finish();
      if (succeeded || refused) return null;
      return reset;
    },
  };
}
