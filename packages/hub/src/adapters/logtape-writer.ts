// Scope: the LogTape log writer (design/hub-observability.md, "Write locally"). LogTape
// stays inside this adapter: it receives only records the core logger has already
// projected, carries each record's trace and span identifiers as explicit context,
// and routes them to one dedicated sink that writes a JSON line per record. Default
// console output is off, and the library's own warnings become one constant line and
// a counter, never the record or error they concern.
import {
  configureSync,
  getLogger,
  type LogLevel as LogTapeLevel,
  resetSync,
} from "@logtape/logtape";
import {
  LOGGING_FAILED_LINE,
  type LogEntry,
  type LogLevel,
  encodeEntry,
} from "../core/log-record.ts";
import type { LogWriter } from "../core/logger.ts";
import { type TextOut, stderrOut } from "./json-lines-writer.ts";

const TO_HUB_LEVEL: Partial<Record<LogTapeLevel, LogLevel>> = {
  debug: "debug",
  info: "info",
  warning: "warn",
  error: "error",
};

export interface LogTapeWriter extends LogWriter {
  /** Warnings LogTape itself reported (a sink that threw): counted, never copied. */
  libraryWarnings(): number;
  /** Release LogTape's process-wide configuration. */
  dispose(): void;
}

/**
 * Configure LogTape for the hub's records and return the writer over it. LogTape's
 * configuration is process-wide, so one writer owns it at a time.
 */
export function createLogTapeWriter(out: TextOut = stderrOut): LogTapeWriter {
  let warnings = 0;
  let pending: Promise<void>[] = [];
  const emit = (line: string): void => {
    pending.push(out(`${line}\n`));
  };
  // A diagnostic the library itself reports must never throw back into it; a
  // failed output still rejects the batch so the bounded logger counts the loss.
  const emitDiagnostic = (line: string): void => {
    try {
      pending.push(out(`${line}\n`));
    } catch (error) {
      pending.push(Promise.reject(error));
    }
  };
  configureSync({
    reset: true,
    sinks: {
      jsonLines: (record) => {
        const level = TO_HUB_LEVEL[record.level];
        const properties = record.properties;
        const atMs = properties.atMs;
        if (
          level === undefined ||
          typeof record.rawMessage !== "string" ||
          typeof atMs !== "number"
        )
          return;
        const fields = properties.fields;
        const entry: LogEntry = {
          atMs,
          level,
          event: record.rawMessage,
          ...(typeof properties.traceId === "string"
            ? { traceId: properties.traceId }
            : {}),
          ...(typeof properties.spanId === "string"
            ? { spanId: properties.spanId }
            : {}),
          fields: (fields ?? {}) as LogEntry["fields"],
        };
        try {
          emit(encodeEntry(entry));
        } catch (error) {
          // The record is lost; let LogTape invoke its diagnostic sink, and
          // keep the batch's failure so the logger counts the loss accurately.
          pending.push(Promise.reject(error));
          throw error;
        }
      },
      diagnostic: () => {
        warnings += 1;
        emitDiagnostic(LOGGING_FAILED_LINE);
      },
    },
    loggers: [
      { category: ["hub"], sinks: ["jsonLines"], lowestLevel: "debug" },
      {
        category: ["logtape", "meta"],
        sinks: ["diagnostic"],
        lowestLevel: "warning",
      },
    ],
  });
  const logger = getLogger(["hub"]);
  return {
    async write(entries) {
      pending = [];
      for (const entry of entries) {
        // Explicit context: the identifiers travel with their own record, so records
        // of interleaved requests never share one.
        const scoped = logger.with({
          ...(entry.traceId === undefined ? {} : { traceId: entry.traceId }),
          ...(entry.spanId === undefined ? {} : { spanId: entry.spanId }),
        });
        const properties = { atMs: entry.atMs, fields: entry.fields };
        if (entry.level === "debug") scoped.debug(entry.event, properties);
        else if (entry.level === "info") scoped.info(entry.event, properties);
        else if (entry.level === "warn") scoped.warn(entry.event, properties);
        else scoped.error(entry.event, properties);
      }
      const writes = pending;
      pending = [];
      await Promise.all(writes);
    },
    libraryWarnings: () => warnings,
    dispose: () => resetSync(),
  };
}
