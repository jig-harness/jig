/**
 * Runs one short-lived program and gives its output as bytes. The child sees
 * the environment its caller names and nothing of this process's own, writes
 * at most the bytes its caller has room for, and is killed at its deadline.
 * (`run` in `plugin/shared/proc.ts` decodes output as text, which replaces
 * the bytes of a path that is not valid UTF-8.)
 */
import { swallow } from "../../plugin/shared/errors.ts";
import {
  attempt,
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";

export interface BoundedOptions {
  cwd: string;
  /** The child's whole environment. */
  env: Record<string, string>;
  /** Text for its standard input; nothing when absent. */
  input?: string;
  /** The most output bytes kept. A child that writes more is killed there. */
  mostBytes: number;
  deadlineMs: number;
}

export interface Bounded {
  bytes: Uint8Array;
  /** Whether the child had more to write than the bound let it. */
  more: boolean;
}

const MOST_DIAGNOSTIC_BYTES = 4 * 1024;

/** Keep the first `most` bytes of `stream` and read the rest away, calling `onMore` when there is any. It ends with the stream or at `stop`. */
async function collect(
  stream: ReadableStream<Uint8Array>,
  most: number,
  stop: AbortSignal,
  onMore: () => void,
): Promise<Bounded> {
  const reader = stream.getReader();
  // A descendant can hold the pipe open after the child is gone.
  const cancel = () =>
    reader
      .cancel()
      .catch((error) =>
        swallow(error, "a stopped child's stream may break; nothing reads it"),
      );
  stop.addEventListener("abort", () => void cancel(), { once: true });
  const kept: Uint8Array[] = [];
  let size = 0;
  for (
    let part = await reader.read();
    !part.done && !stop.aborted;
    part = await reader.read()
  ) {
    if (size <= most) kept.push(part.value);
    if (size <= most && size + part.value.length > most) onMore();
    size += part.value.length;
  }
  return { bytes: Buffer.concat(kept).subarray(0, most), more: size > most };
}

/**
 * Run `argv` and answer its standard output when it exits with zero or is
 * stopped at its byte bound. A failure's reason names the program and how it
 * ended; what it wrote to its error output is the cause, for a log.
 */
export async function runBounded(
  argv: [string, ...string[]],
  options: BoundedOptions,
): Promise<Outcome<Bounded, "child-failed">> {
  const [program] = argv;
  const { cwd, env, input, mostBytes, deadlineMs } = options;
  const deadline = AbortSignal.timeout(deadlineMs);
  const started = attempt("child-failed", program, () =>
    Bun.spawn(argv, {
      cwd,
      env,
      stdin: input === undefined ? "ignore" : Buffer.from(input),
      stdout: "pipe",
      stderr: "pipe",
      signal: deadline,
      killSignal: "SIGKILL",
    }),
  );
  if (!started.ok)
    return failed(
      "child-failed",
      `${program} could not start`,
      started.failure.cause,
    );
  const child = started.value;
  const [output, errors] = await Promise.all([
    collect(child.stdout, mostBytes, deadline, () => child.kill("SIGKILL")),
    collect(child.stderr, MOST_DIAGNOSTIC_BYTES, deadline, () => undefined),
  ]);
  const code = await child.exited;
  if (output.more) return ok(output);
  if (deadline.aborted)
    return failed("child-failed", `${program} ran past ${deadlineMs} ms`);
  if (code === 0) return ok(output);
  const said = Buffer.from(errors.bytes).toString().trim();
  return failed(
    "child-failed",
    `${program} exited ${code}`,
    new JigError("child-error-output", said),
  );
}
