import { writeSync } from "node:fs";

type FatalReason = "uncaughtException" | "unhandledRejection" | "process.exit";

function killHub(reason: FatalReason) {
  // Bun closes SQLite on exit. That can checkpoint the recovery log outside
  // the Hub's recorded fold. Write only the reason code, before killing.
  try {
    writeSync(2, `{"event":"hub.fatal","reason":"${reason}"}\n`);
  } finally {
    process.kill(process.pid, "SIGKILL");
  }
}

/** Install only for the executable, before any command can open SQLite. */
export function guardHubExit(): Disposable {
  const exception = () => killHub("uncaughtException");
  const rejection = () => killHub("unhandledRejection");
  // An explicit exit bypasses disposal, even when called with code zero.
  const exit = () => killHub("process.exit");
  process.prependListener("uncaughtException", exception);
  process.prependListener("unhandledRejection", rejection);
  process.prependListener("exit", exit);
  return {
    [Symbol.dispose]() {
      process.off("exit", exit);
      process.off("unhandledRejection", rejection);
      process.off("uncaughtException", exception);
    },
  };
}
