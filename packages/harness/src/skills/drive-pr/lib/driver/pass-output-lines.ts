/** Read a pass's forwarded output one line at a time, within a line-length bound. */
import { StringDecoder } from "node:string_decoder";

const MAX_LINE_CHARS = 256 * 1024;

export interface LineObserver {
  write(bytes: Buffer): void;
  finish(): void;
}

/**
 * A line observer for one output stream, calling `read` with each complete
 * line and the trailing one on `finish`. Discards an oversized line through
 * its newline so a suffix cannot be mistaken for a harness error at the
 * beginning of a new line.
 */
export function observeLines(read: (line: string) => void): LineObserver {
  const decoder = new StringDecoder("utf8");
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
        if (pending !== null) read(pending);
        pending = "";
      }
    },
    finish() {
      const trailing = decoder.end();
      if (
        pending !== null &&
        pending.length + trailing.length <= MAX_LINE_CHARS
      )
        read(pending + trailing);
    },
  };
}
