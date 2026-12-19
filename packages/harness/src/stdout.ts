// Scope: who may write standard output while frames are exchanged on it: the
// one writer handed out here. Everything else that would print there, a stray
// `console.log` included, goes to standard error instead.
import { frameLine } from "./frames.ts";
import { ok, type Outcome, refuse } from "./refusal.ts";

/** Writes one frame; a frame over its cap is refused and nothing is written. */
export type WriteFrame = (
  kind: string,
  body: string,
) => Promise<Outcome<undefined>>;

const PRINTING = ["log", "info", "debug", "table", "dir", "group"] as const;

const unread = (): void => undefined;

/** Keeps the harness running when nobody reads what it says any more: whatever it started must still be ended. */
export function outliveReaders(): void {
  process.stdout.on("error", unread);
  process.stderr.on("error", unread);
}

/** Takes standard output for frames, for the rest of the process. */
export function takeStdout(): WriteFrame {
  const print = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(
    process.stderr,
  ) as typeof process.stdout.write;
  for (const name of PRINTING) console[name] = console.error;
  return async (kind, body) => {
    const line = frameLine(kind, body);
    if (!line.ok) return line;
    return new Promise((resolve) => {
      print(line.value, (error) =>
        resolve(
          error
            ? refuse(
                "dependency-unavailable",
                "nobody reads standard output any more",
              )
            : ok(undefined),
        ),
      );
    });
  };
}
