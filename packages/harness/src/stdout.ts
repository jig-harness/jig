// Scope: who may write standard output while frames are exchanged on it: the
// one writer handed out here. Everything else that would print there, a stray
// `console.log` included, goes to standard error instead.
import { frameLine } from "./frames.ts";
import { errorName, ok, type Outcome, refuse } from "./refusal.ts";
import { now } from "./time.ts";

/** Writes one frame; a frame over its cap is refused and nothing is written. */
export type WriteFrame = (
  kind: string,
  body: string,
  deadlineAtMs?: number,
) => Promise<Outcome<undefined>>;

const PRINTING = ["log", "info", "debug", "table", "dir", "group"] as const;

/** How a stream says that its reader is gone, which ends nothing here. */
export const GONE: readonly string[] = ["EPIPE", "ERR_STREAM_DESTROYED"];

/** Says why a standard stream failed, once each, unless its reader is merely gone. */
function tell(which: string, error: unknown): void {
  const name = errorName(error);
  if (GONE.includes(name) || told.has(which)) return;
  told.add(which);
  process.stderr.write(`jig: standard ${which} failed (${name})\n`);
}
const told = new Set<string>();

/** Keeps the harness running when nobody reads what it says any more: whatever it started must still be ended. */
export function outliveReaders(): void {
  process.stdout.on("error", (error) => tell("output", error));
  process.stderr.on("error", (error) => tell("error", error));
}

/** Takes standard output for frames, for the rest of the process. */
export function takeStdout(signal?: AbortSignal): WriteFrame {
  const print = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(
    process.stderr,
  ) as typeof process.stdout.write;
  for (const name of PRINTING) console[name] = console.error;
  let unavailable = false;
  return async (kind, body, deadlineAtMs = now() + 5_000) => {
    if (unavailable || signal?.aborted || deadlineAtMs <= now())
      return refuse("dependency-unavailable", "standard output is unavailable");
    const line = frameLine(kind, body);
    if (!line.ok) return line;
    return new Promise((resolve) => {
      const settle = (outcome: Outcome<undefined>): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        resolve(outcome);
      };
      const stop = (): void => {
        unavailable = true;
        process.stdout.destroy();
        settle(
          refuse("dependency-unavailable", "standard output write was stopped"),
        );
      };
      const timer = setTimeout(
        stop,
        Math.min(5_000, Math.max(0, deadlineAtMs - now())),
      );
      signal?.addEventListener("abort", stop, { once: true });
      print(line.value, (error) =>
        settle(
          error
            ? refuse(
                "dependency-unavailable",
                `standard output cannot be written (${errorName(error)})`,
              )
            : ok(undefined),
        ),
      );
    });
  };
}
