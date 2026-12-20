import { FORGE_ACCOUNTING_UNAVAILABLE } from "./trace.ts";
/** The longest prefix of `text` that fits `room` bytes, backed up to the start of the character the limit cuts, so a complete character is kept as it is and a cut one is dropped. */
function keepWhole(text: string, room: number): string {
  const whole = Buffer.from(text);
  let end = Math.min(whole.length, Math.max(0, room));
  while (end > 0 && end < whole.length && ((whole[end] ?? 0) & 0xc0) === 0x80)
    end--;
  return whole.subarray(0, end).toString("utf8");
}

/** What of a chunk fits under the byte bound, enforced before appending: a chunk that crosses it keeps only what fits, so the result never holds more than the limit. */
function fitToLimit(
  text: string,
  length: number,
  bytes: number,
  limit: number,
): { kept: string; over: boolean } {
  if (bytes + length <= limit) return { kept: text, over: false };
  return { kept: keepWhole(text, limit - bytes), over: true };
}

/** How much of a failed child's error output `RunResult.stderrTail` keeps. */
export const STDERR_TAIL_BYTES = 4 * 1024;

/** The last `STDERR_TAIL_BYTES` of `text`, cut on a character boundary. */
export function lastBytes(text: string): string {
  if (text.length <= STDERR_TAIL_BYTES / 4) return text;
  const bytes = Buffer.from(text);
  if (bytes.length <= STDERR_TAIL_BYTES) return text;
  return bytes
    .subarray(bytes.length - STDERR_TAIL_BYTES)
    .toString("utf8")
    .replace(/^\uFFFD+/, "");
}

/** Maximum captured stdout and stderr bytes before the command is cancelled. */
export const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
import type { ChildProcess } from "node:child_process";

/** Timers share a lifecycle with captured output and cancellation settlement. */
export interface ProcessTimers {
  kill?: NodeJS.Timeout;
  escalate?: NodeJS.Timeout;
  stop?: NodeJS.Timeout;
}
/** Cancel every timer a run armed. */
export function clearProcessTimers(timers: ProcessTimers): void {
  for (const t of [timers.kill, timers.escalate, timers.stop])
    if (t) clearTimeout(t);
}

/** Inspect ignored diagnostics only when a parent requested forge accounting. */
export function accountingStderr(mode: "pipe" | "inherit" | "ignore" = "pipe") {
  return mode === "ignore" && process.env.JIG_FORGE_CALL_COUNT_FILE
    ? "pipe"
    : mode;
}

interface OutputOptions {
  stdout?: "pipe" | "inherit" | "ignore";
  stderr?: "pipe" | "inherit" | "ignore";
  /**
   * Redact stderr before any captured part, including its bounded tail, is
   * retained. The callback owns any cross-chunk state and is flushed with an
   * empty final chunk when the child closes.
   */
  redactStderr?: (text: string, final?: boolean) => string;
  /** Whether a complete stdout line is retained; see `RunOptions`. */
  keepStdoutLine?: (line: string) => boolean;
  maxBufferBytes?: number;
  onOutput?: (stream: "stdout" | "stderr", text: string) => void;
  onInheritedOutput?: (stream: "stdout" | "stderr", bytes: Buffer) => void;
  onChunk?: (
    stream: "stdout" | "stderr",
    bytes: number,
    captured: boolean,
  ) => void;
}

/** Pipe observed streams so they can be forwarded without being captured. */
export function observedStdio(
  options: OutputOptions & { stdin?: string },
): ("pipe" | "inherit" | "ignore")[] {
  const mode = (value: "pipe" | "inherit" | "ignore") =>
    value === "inherit" && options.onInheritedOutput !== undefined
      ? "pipe"
      : value;
  return [
    options.stdin === undefined ? "ignore" : "pipe",
    mode(options.stdout ?? "pipe"),
    mode(accountingStderr(options.stderr)),
  ];
}
interface OutputCancellation {
  timedOut(): boolean;
  signalTree(signal: NodeJS.Signals): void;
  settle(code: number): void;
  timers: ProcessTimers;
}

/** Give observed output written before exit a brief drain without waiting on other pipe writers. */
const OBSERVED_DRAIN_MS = 100;

function closeObservedOutput(
  child: ChildProcess,
  streams: NonNullable<ChildProcess["stdout"]>[],
  hasCapturedOutput: boolean,
  timers: ProcessTimers,
): void {
  if (streams.length === 0) return;
  child.once("exit", () => {
    // With inherited output the leader's exit ends its deadline. Preserve
    // that even when draining our extra pipes, and leave cancellation
    // escalation and regular captured streams to their existing handlers.
    if (!hasCapturedOutput) clearTimeout(timers.kill);
    const drain = setTimeout(() => {
      // A descendant can retain an inherited pipe after the leader exits.
      // We must bound that wait, but do not make a dropped diagnostic silent.
      for (const stream of streams) {
        console.error(
          "jig: inherited output forwarding ended before the stream closed; later diagnostics may be incomplete",
        );
        stream.destroy();
      }
    }, OBSERVED_DRAIN_MS);
    child.once("close", () => clearTimeout(drain));
  });
}

/** A bounded marker scan relays accounting failure without retaining diagnostics. */
function accountingOutput(): (text: string) => void {
  const accounting = Boolean(process.env.JIG_FORGE_CALL_COUNT_FILE);
  let window = "";
  let reported = false;
  return (text) => {
    if (!accounting || reported) return;
    const inspected = window + text;
    if (inspected.includes(FORGE_ACCOUNTING_UNAVAILABLE)) {
      console.error(FORGE_ACCOUNTING_UNAVAILABLE);
      reported = true;
    }
    window = inspected.slice(-(FORGE_ACCOUNTING_UNAVAILABLE.length - 1));
  };
}

/** Bounded capture keeps diagnostics after acceptance stops and ends runaway output. */
export function captureRun(
  child: ChildProcess,
  options: OutputOptions,
  control: Omit<OutputCancellation, "timers">,
) {
  const timers: ProcessTimers = {};
  const output = captureProcessOutput(child, options, { ...control, timers });
  return { timers, output };
}

/**
 * Hold stdout until each line completes and pass on the lines `keep` accepts.
 * A line longer than `limit` is passed through unfiltered, so the caller's
 * buffer bound still ends a child that never completes one.
 */
function lineFilter(keep: (line: string) => boolean, limit: number) {
  let pending = "";
  let held = 0;
  /** Whether the current line already passed the bound and is flowing. */
  let flowing = false;
  const complete = (end: string): string => {
    const line = pending + end;
    const kept = flowing || keep(line) ? line : "";
    pending = "";
    held = 0;
    flowing = false;
    return kept;
  };
  const hold = (rest: string): string => {
    if (flowing) return rest;
    pending += rest;
    held += Buffer.byteLength(rest);
    if (held <= limit) return "";
    const over = pending;
    pending = "";
    held = 0;
    flowing = true;
    return over;
  };
  return (chunk: string, final = false): string => {
    const lines = chunk.split("\n");
    const rest = lines.pop() ?? "";
    let out = "";
    for (const line of lines) out += complete(`${line}\n`);
    out += hold(rest);
    if (final && pending !== "") out += complete("");
    return out;
  };
}

function captureProcessOutput(
  child: ChildProcess,
  options: OutputOptions,
  cancellation: OutputCancellation,
) {
  let stdout = "";
  let stderr = "";
  let tail = "";
  let bytes = 0;
  let received = 0;
  let bufferExceeded = false;
  const inspectAccounting = accountingOutput();
  const filterStdout =
    options.keepStdoutLine === undefined
      ? undefined
      : lineFilter(
          options.keepStdoutLine,
          options.maxBufferBytes ?? MAX_BUFFER_BYTES,
        );
  const cancelled = (): boolean => bufferExceeded || cancellation.timedOut();
  const redact = (
    stream: "stdout" | "stderr",
    text: string,
    final: boolean,
  ) => {
    if (stream === "stderr") return options.redactStderr?.(text, final) ?? text;
    // Output rejected after cancellation never joins a line held from before it.
    if (cancelled() && !final) return text;
    return filterStdout?.(text, final) ?? text;
  };
  const overflow = (): void => {
    if (bufferExceeded || cancellation.timedOut()) return;
    bufferExceeded = true;
    if (cancellation.timers.kill) clearTimeout(cancellation.timers.kill);
    cancellation.signalTree("SIGTERM");
    cancellation.timers.escalate = setTimeout(() => {
      cancellation.signalTree("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      cancellation.settle(1);
    }, 2000);
  };
  const capture = (
    stream: "stdout" | "stderr",
    text: string,
    length: number,
  ): void => {
    const fit = fitToLimit(
      text,
      length,
      bytes,
      options.maxBufferBytes ?? MAX_BUFFER_BYTES,
    );
    if (stream === "stdout") stdout += fit.kept;
    else stderr += fit.kept;
    bytes += fit.over
      ? (options.maxBufferBytes ?? MAX_BUFFER_BYTES) + 1 - bytes
      : length;
    options.onOutput?.(stream, fit.kept);
    if (fit.over || bytes > (options.maxBufferBytes ?? MAX_BUFFER_BYTES))
      overflow();
  };
  const receive = (
    stream: "stdout" | "stderr",
    text: string,
    final = false,
  ): void => {
    const raw = Buffer.byteLength(text);
    text = redact(stream, text, final);
    // Discarded stdout lines are not output the bound has to hold.
    const incoming =
      stream === "stdout" && filterStdout !== undefined
        ? Buffer.byteLength(text)
        : raw;
    if (stream === "stderr") inspectAccounting(text);
    // Ignored output never contributes to captured diagnostics or their budget.
    // Keep only enough overlap to recognize a marker split across chunks.
    if (stream === "stderr" && options.stderr === "ignore") {
      return;
    }
    if (stream === "stderr") tail = lastBytes(tail + text);
    // A held stdout line arrived before any cancellation, so its flush is kept.
    const heldLine = final && stream === "stdout" && filterStdout !== undefined;
    const captured = heldLine || !cancelled();
    // A redactor may hold output back; the bound limits what the child sends.
    received += incoming;
    if (captured && received > (options.maxBufferBytes ?? MAX_BUFFER_BYTES))
      overflow();
    const length = Buffer.byteLength(text);
    if (captured) capture(stream, text, length);
    options.onChunk?.(stream, length, captured);
  };
  const observed: NonNullable<ChildProcess["stdout"]>[] = [];
  let hasCapturedOutput = false;
  for (const stream of ["stdout", "stderr"] as const) {
    const source = child[stream];
    if (source === null) continue;
    const observe = options.onInheritedOutput;
    if (options[stream] === "inherit" && observe !== undefined) {
      observed.push(source);
      source.on("data", (chunk: Buffer) => observe(stream, chunk));
      source.pipe(stream === "stdout" ? process.stdout : process.stderr, {
        end: false,
      });
    } else {
      hasCapturedOutput = true;
      source.setEncoding("utf8");
      source.on("data", (text: string) => receive(stream, text));
    }
  }
  closeObservedOutput(child, observed, hasCapturedOutput, cancellation.timers);
  return {
    finish() {
      if (filterStdout !== undefined) receive("stdout", "", true);
      if (options.redactStderr !== undefined) receive("stderr", "", true);
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    get tail() {
      return tail;
    },
    get bufferExceeded() {
      return bufferExceeded;
    },
  };
}
