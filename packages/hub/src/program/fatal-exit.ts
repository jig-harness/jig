import { writeSync } from "node:fs";

type StrayReason = "uncaughtException" | "unhandledRejection";
type FatalReason = StrayReason | "process.exit";

const FRAME =
  /^\s*at (?:async |new )*(?:([\w$.<>]{1,80}) )?\(?.*?([\w.-]+:\d+:\d+)\)?$/;

/** What an error may leave in the log: its kind, a system code and where it
 * was thrown. Its message can quote a request or a credential. */
function origin(error: unknown) {
  try {
    if (!(error instanceof Error)) return { error: typeof error };
    const { code, message, stack = "" } = error as Error & { code?: unknown };
    // The stack repeats the message, which may look like a place.
    const frames = stack.slice(stack.indexOf(message) + message.length);
    const at = frames.split("\n").flatMap((line) => {
      const [, name, place] = FRAME.exec(line) ?? [];
      return place ? [name ? `${name} ${place}` : place] : [];
    });
    return {
      error: /^\w{1,40}$/.test(error.name) ? error.name : "Error",
      ...(typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)
        ? { code }
        : {}),
      at: at.slice(0, 4),
    };
  } catch {
    return { error: "unreadable" };
  }
}

function report(event: string, reason: FatalReason, error?: unknown) {
  const from = reason === "process.exit" ? {} : origin(error);
  try {
    writeSync(2, `${JSON.stringify({ event, reason, ...from })}\n`);
  } catch {
    // Nobody reads the log. That must not decide how the process goes on.
  }
}

/** Bun closes SQLite when the process exits, which moves the recovery log's
 * entries into its main file without the Hub's note of it. No release starts
 * on such a log again. A kill leaves both files as they are.
 *
 * Install only for the executable, before any command can open SQLite. */
export function guardHubExit() {
  let serving = false;
  const kill = (reason: FatalReason, error?: unknown) => {
    report("hub.fatal", reason, error);
    process.kill(process.pid, "SIGKILL");
  };
  // Such an error comes from work that nothing waits for. A storage change is
  // awaited by its request, which rolls it back when it fails. So the Hub goes
  // on: its end would also end the agents of a dispatcher bound to its unit.
  const stray = (reason: StrayReason) => (error: unknown) =>
    serving ? report("hub.stray-error", reason, error) : kill(reason, error);
  const exception = stray("uncaughtException");
  const rejection = stray("unhandledRejection");
  // An explicit exit bypasses disposal, even when called with code zero.
  const exit = () => kill("process.exit");
  process.prependListener("uncaughtException", exception);
  process.prependListener("unhandledRejection", rejection);
  process.prependListener("exit", exit);
  return {
    /** Until `run` settles, an error that nothing caught is logged and the Hub
     * goes on. At any other time it is fatal. */
    async whileServing(run: () => Promise<void>) {
      serving = true;
      try {
        await run();
      } finally {
        serving = false;
      }
    },
    /** The command closed what it opened, so the process may exit. */
    allowExit() {
      process.off("exit", exit);
    },
  };
}
