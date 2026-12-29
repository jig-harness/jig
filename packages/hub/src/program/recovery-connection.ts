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
import { faultOf, sameFileSystem } from "../recovery-log/sqlite-place.ts";
import type { BoundedLogger } from "../core/logger.ts";
import type { RecoverySource } from "./config.ts";
import { checked, Refusal } from "./failure.ts";

export type Logger = Pick<BoundedLogger, "log">;

/** Told of each problem that a command met, as the server or its driver names
 * it. It decides nothing. */
export type Meet = (problem: unknown) => void;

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

/** The first look at both files, so a disk that cannot be read shows here. */
function sharesDisk(logPath: string, copyPath: string): boolean {
  try {
    return sameFileSystem(logPath, copyPath);
  } catch (error) {
    // The path that could not be looked at. The error may name none.
    const at =
      error instanceof Error && "path" in error && error.path === copyPath
        ? copyPath
        : logPath;
    throw Refusal.log(faultOf(error, at));
  }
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
  if (copyPath !== undefined && sharesDisk(logPath, copyPath))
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
  meet: Meet | undefined,
): RecoveryConnection {
  let isClosed = false;
  const options = {
    onDiagnostic({
      kind,
      code,
    }: {
      kind: "deadline" | "database-error";
      code?: string;
    }) {
      logger.log({ level: "error", event: "hub.recovery", fields: { kind } });
      // The clean-up of a session can fail after this was closed. By then the
      // next try has begun, and it did not meet that.
      if (!isClosed) meet?.({ code: code ?? kind });
    },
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
    [Symbol.asyncDispose]() {
      isClosed = true;
      return log.close();
    },
  };
}

export const connect = (source: RecoverySource, logger: Logger, meet?: Meet) =>
  "logPath" in source
    ? connectFile(source.logPath, source.copyPath, logger)
    : connectPostgres(source.url, source.readOperatorUrl, logger, meet);
