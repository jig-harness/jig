import type {
  HostedRecoveryLog,
  RecoveryCoordinatorPort,
} from "../recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../recovery-log/postgres.ts";
import {
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
  RecoveryLogFault,
} from "../recovery-log/sqlite.ts";
import { sameFileSystem } from "../recovery-log/sqlite-place.ts";
import type { BoundedLogger } from "../core/logger.ts";
import type { RecoverySource } from "./config.ts";
import { checked, Refusal } from "./failure.ts";

export type Logger = Pick<BoundedLogger, "log">;

/** The open recovery log of one command, whichever adapter keeps it. */
export interface RecoveryConnection extends AsyncDisposable {
  readonly log: HostedRecoveryLog;
  /** Where a log in a file is. */
  readonly logPath?: string;
  /** Open the operator's handle, which moves the fence. The caller closes it
   * before the Hub serves. */
  openCoordinator(): RecoveryCoordinatorPort & AsyncDisposable;
  /** What made a log in a file refuse the last call. */
  fault(): RecoveryLogFault | undefined;
}

export function openLogFile<T>(open: () => T): T {
  try {
    return open();
  } catch (error) {
    if (error instanceof RecoveryLogFault) throw Refusal.log(error);
    throw error;
  }
}

function connectFile(
  logPath: string,
  copyPath: string | undefined,
  logger: Logger,
): RecoveryConnection {
  let last: RecoveryLogFault | undefined;
  if (copyPath !== undefined && sameFileSystem(logPath, copyPath))
    logger.log({
      level: "warn",
      event: "hub.recovery-copy",
      fields: { state: "same-filesystem" },
    });
  const options = {
    ...(copyPath === undefined ? {} : { copyPath }),
    onFault(fault: RecoveryLogFault) {
      last = fault;
      logger.log({
        level: "error",
        event: "hub.recovery",
        fields: { kind: fault.code },
      });
    },
  };
  const log = openLogFile(() => openSqliteRecoveryLog(logPath, options));
  return {
    log,
    logPath,
    openCoordinator() {
      const coordinator = openLogFile(() =>
        openSqliteRecoveryCoordinator(logPath, options),
      );
      return {
        ...coordinator,
        async [Symbol.asyncDispose]() {
          coordinator[Symbol.dispose]();
        },
      };
    },
    fault: () => last,
    async [Symbol.asyncDispose]() {
      log[Symbol.dispose]();
    },
  };
}

function connectPostgres(
  url: string,
  readOperatorUrl: () => string,
  logger: Logger,
): RecoveryConnection {
  const options = {
    onDiagnostic: ({ kind }: { kind: "deadline" | "database-error" }) =>
      logger.log({ level: "error", event: "hub.recovery", fields: { kind } }),
  };
  const log = checked("recovery-unavailable", () =>
    openPostgresRecoveryLog(url, options),
  );
  return {
    log,
    openCoordinator() {
      const coordinator = checked("recovery-unavailable", () =>
        openPostgresRecoveryCoordinator(readOperatorUrl(), options),
      );
      return {
        ...coordinator,
        [Symbol.asyncDispose]: () => coordinator.close(),
      };
    },
    fault: () => undefined,
    [Symbol.asyncDispose]: () => log.close(),
  };
}

export const connect = (source: RecoverySource, logger: Logger) =>
  "logPath" in source
    ? connectFile(source.logPath, source.copyPath, logger)
    : connectPostgres(source.url, source.readOperatorUrl, logger);
