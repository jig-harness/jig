// Scope: the plain JSON-lines log writer, one record per line on standard error
// (design/hub-observability.md, "Write locally"). It is the fallback beside the LogTape
// writer, and it is deliberately trivial: the logger's projection and bounds do all the
// protecting. Standard output stays exclusive to command results and worker messages.
import { encodeEntry } from "../core/log-record.ts";
import type { LogWriter } from "../core/logger.ts";

/** Emit text and settle when it was accepted. */
export type TextOut = (text: string) => Promise<void>;

/** Standard error, settling on the write's own callback so a stalled pipe shows as a slow write. */
export const stderrOut: TextOut = (text) =>
  new Promise((resolve, reject) => {
    process.stderr.write(text, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });

export function createJsonLinesWriter(out: TextOut = stderrOut): LogWriter {
  return {
    async write(entries) {
      if (entries.length === 0) return;
      await out(`${entries.map(encodeEntry).join("\n")}\n`);
    },
  };
}
