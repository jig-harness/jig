/**
 * Starting the verified standalone harness: its environment, the handshake
 * that must succeed first, and the invocation the caller asked for. Every
 * start names the binary by its absolute path and passes the arguments as a
 * list, so no shell reads them and `PATH` is not searched.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { attempt, type Failure, ok } from "../shared/outcome.ts";
import { type Infer, matches, s } from "../shared/shapes.ts";
import { errorName, trustedDigest } from "./standalone-harness-files.ts";
import {
  DIGEST,
  PROTOCOL_VERSION,
  type VerifiedHarness,
} from "./standalone-harness-release.ts";

/** The most a handshake frame holds, its newline included. */
const FRAME_BYTES = 16 * 1024;
/**
 * How long the harness has to start, verify its installed build, reply and exit.
 * Match the dispatcher's handshake budget so those checks can finish on a busy host.
 */
export const HANDSHAKE_MS = 10_000;
const NEWLINE = 10;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * The variables that make a program load code its release does not hold: the
 * dynamic loader's (`LD_*`, `DYLD_*`) and the ones Bun and Node read. A
 * compiled Bun program still preloads what `BUN_OPTIONS` names, and with
 * `BUN_BE_BUN=1` it is plain Bun and not the harness at all.
 */
const LOADER_VARIABLE = /^(?:BUN_|LD_|DYLD_|NODE_OPTIONS$|NODE_PATH$)/;

/** Why a checked harness did not run, or did not get its arguments. */
export interface StartFailure extends Failure<"version-incompatible"> {
  /** The harness already said on standard error how to reinstall. */
  isRepairGiven?: boolean;
}

type Started<T> = { ok: true; value: T } | { ok: false; failure: StartFailure };

const refused = (
  reason: string,
  more: Pick<StartFailure, "cause" | "isRepairGiven"> = {},
): Started<never> => ({
  ok: false,
  failure: { code: "version-incompatible", reason, ...more },
});

/** The system's code is in the reason: a missing permission needs no reinstall. */
const unstartable = (cause: unknown): string =>
  `the harness could not be started (${errorName(cause)})`;

const signalExit = (signal: NodeJS.Signals): number =>
  128 + constants.signals[signal];

/** Forward stops from before spawn until the caller finishes with the child. */
function spawnWithStops<T extends ChildProcess>(start: () => T) {
  let child: T | undefined;
  let received: NodeJS.Signals | undefined;
  const forward = (signal: NodeJS.Signals) => {
    received = signal;
    child?.kill(signal);
  };
  const stopForwarding = () => {
    for (const signal of STOP_SIGNALS) process.off(signal, forward);
  };
  for (const signal of STOP_SIGNALS) process.on(signal, forward);
  try {
    child = start();
  } catch (cause) {
    stopForwarding();
    return refused(unstartable(cause), { cause });
  }
  if (received !== undefined) child.kill(received);
  return ok({ child, stopForwarding, receivedStop: () => received });
}

/** Where and how the harness runs. */
export interface Session {
  cwd: string;
  /** Already without the loader's variables. */
  env: NodeJS.ProcessEnv;
  handshakeMs: number;
}

/** `env` without any variable that loads code; Windows reads their names in any case. */
export function harnessEnvironment(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const name = (key: string) =>
    platform === "win32" ? key.toUpperCase() : key;
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !LOADER_VARIABLE.test(name(key))),
  );
}

const CLOSED = { additionalProperties: false } as const;
const messageId = s.string({
  pattern: "^[A-Za-z0-9._-]+$",
  minLength: 1,
  maxLength: 128,
});
const meta = s.optional(
  s.object(
    {
      serverTimeMs: s.integer({ minimum: 0 }),
      traceId: s.string({ pattern: "^(?!0{32}$)[a-f0-9]{32}$" }),
      spanId: s.optional(s.string({ pattern: "^(?!0{16}$)[a-f0-9]{16}$" })),
      requestId: s.optional(messageId),
      retryMs: s.optional(
        s.nullable(s.integer({ minimum: 0, maximum: 86_400_000 })),
      ),
    },
    CLOSED,
  ),
);

/** The harness's answer, as the hub protocol's `harnessHandshakeReply` declares it. */
const REPLY = s.object(
  {
    kind: s.literal("harness.handshake"),
    v: s.literal(1),
    id: messageId,
    replyTo: messageId,
    meta,
    payload: s.object(
      {
        harnessDigest: s.string({ pattern: DIGEST.source }),
        protocolVersion: s.integer({ minimum: 1 }),
        supportedWorkflows: s.array(
          s.enum([
            "pickup",
            "conflict.resolve",
            "review.respond",
            "ci.repair",
            "followup.execute",
            "owner.duty",
          ]),
          { minItems: 1, maxItems: 16 },
        ),
        ready: s.boolean(),
      },
      CLOSED,
    ),
  },
  CLOSED,
);

/** The protocol's error envelope, as far as a refusal here reads it. */
const REFUSAL = s.object({
  kind: s.literal("error"),
  v: s.literal(1),
  payload: s.object({
    code: s.string({ pattern: "^[a-z][a-z0-9-]{1,63}$" }),
    reason: s.string({ minLength: 1, maxLength: 512 }),
  }),
});

/** What one handshake session came to: what it printed and how it ended, or why it was cut short. */
type Exchange =
  | { stopped: NodeJS.Signals }
  | { cut: string; cause?: unknown }
  | { cut: null; stdout: Buffer; end: End };

/** How the harness's process ended: with an exit code, or by a signal. */
interface End {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/**
 * One `jig stdio` session that sends only `frame` and collects the answer.
 * Close input with the request so the harness can exit after replying
 * without waiting for the launcher to be scheduled again. Past the deadline
 * or the frame limit the session is killed.
 */
function exchange(
  binary: string,
  frame: string,
  session: Session,
): Promise<Exchange> {
  return new Promise((settle) => {
    const started = spawnWithStops(() =>
      spawn(binary, ["stdio"], {
        cwd: session.cwd,
        env: session.env,
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "inherit"],
      }),
    );
    if (!started.ok) {
      settle({ cut: started.failure.reason, cause: started.failure.cause });
      return;
    }
    const { child, stopForwarding, receivedStop } = started.value;
    const chunks: Buffer[] = [];
    let size = 0;
    let ended = false;
    const end = (result: Exchange) => {
      if (ended) return;
      ended = true;
      clearTimeout(deadline);
      stopForwarding();
      if ("cut" in result && result.cut !== null) child.kill("SIGKILL");
      child.stdout.destroy();
      const stopped = receivedStop();
      settle(stopped === undefined ? result : { stopped });
    };
    const deadline = setTimeout(
      () =>
        end({
          cut: `the harness did not complete the handshake within ${session.handshakeMs / 1000} s`,
        }),
      session.handshakeMs,
    );
    child.on("error", (cause) => end({ cut: unstartable(cause), cause }));
    child.on("close", (code, signal) =>
      end({ cut: null, stdout: Buffer.concat(chunks), end: { code, signal } }),
    );
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > FRAME_BYTES) {
        end({
          cut: `the harness answered the handshake with more than ${FRAME_BYTES} bytes`,
        });
        return;
      }
      chunks.push(chunk);
    });
    // A harness that ends before it reads closes the pipe; its exit says so.
    child.stdin.on("error", () => undefined);
    child.stdin.end(frame);
  });
}

/** The one JSON value a session printed on its one line, or `undefined`. */
function oneFrame(stdout: Buffer): unknown {
  if (stdout.indexOf(NEWLINE) !== stdout.length - 1) return undefined;
  const parsed = attempt("malformed", "the handshake reply", (): unknown =>
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout),
    ),
  );
  return parsed.ok ? parsed.value : undefined;
}

/** How a harness that did not end its session normally ended it, or `null`. */
function endProblem({ code, signal }: End): string | null {
  if (signal !== null)
    return `the harness ended the handshake by the signal ${signal}`;
  return code === 0
    ? null
    : `the harness ended the handshake with exit ${code}`;
}

/** Why the harness's answer does not let the invocation start, or `null`. */
function replyProblem(
  reply: Infer<typeof REPLY>,
  id: string,
  harness: VerifiedHarness,
): string | null {
  const { payload } = reply;
  if (reply.replyTo !== id)
    return "the harness answered another message than the handshake";
  if (payload.harnessDigest !== harness.digest)
    return `the harness that answered has the digest ${payload.harnessDigest}, not ${harness.digest}`;
  if (payload.protocolVersion !== PROTOCOL_VERSION)
    return `the harness that answered speaks protocol version ${payload.protocolVersion}, not ${PROTOCOL_VERSION}`;
  return payload.ready ? null : "the harness answered that it is not ready";
}

/** Confirms readiness before any work, or gives the exit code for an interrupted handshake. */
export async function handshake(
  harness: VerifiedHarness,
  session: Session,
): Promise<Started<true | number>> {
  const id = `launcher-${randomUUID()}`;
  const request = {
    kind: "harness.handshake",
    v: 1,
    id,
    payload: {
      expectedManifestDigest: harness.manifestDigest,
      expectedPackageDigest: harness.digest,
      protocolVersion: PROTOCOL_VERSION,
      // Only a dispatcher starts managed work, and it makes its own handshake.
      managedMode: false,
    },
  };
  const result = await exchange(
    harness.path,
    `${JSON.stringify(request)}\n`,
    session,
  );
  if ("stopped" in result) return ok(signalExit(result.stopped));
  return result.cut === null
    ? judged(result.stdout, result.end, id, harness)
    : refused(result.cut, { cause: result.cause });
}

/**
 * What a completed session says: the harness's own refusal first, then a
 * session that failed, whose answer may be missing or cut off, then the reply.
 */
function judged(
  stdout: Buffer,
  end: End,
  id: string,
  harness: VerifiedHarness,
): Started<true> {
  const reply = oneFrame(stdout);
  if (matches(REFUSAL, reply)) {
    const { code, reason } = reply.payload;
    return refused(`the harness refused the handshake (${code}): ${reason}`, {
      // The only code the harness follows with the reinstall step.
      isRepairGiven: code === "version-incompatible",
    });
  }
  const ended = endProblem(end);
  if (ended !== null) return refused(ended);
  if (!matches(REPLY, reply))
    return refused("the harness did not answer the handshake with its reply");
  const problem = replyProblem(reply, id, harness);
  return problem === null ? ok(true) : refused(problem);
}

/**
 * Runs the harness with `args` on the caller's own standard streams, so its
 * diagnostics never reach standard output, passes on the stop signals the
 * launcher gets, and gives the harness's exit code (128 and the signal's
 * number when one ended it).
 */
export function invoke(
  harness: VerifiedHarness,
  args: readonly string[],
  session: Session,
): Promise<Started<number>> {
  // The program is checked once more right before it gets the work: its
  // bytes and every folder above it still belong to this user or root.
  const again = trustedDigest("the harness", harness.path, session.cwd);
  if (!again.ok) return Promise.resolve(refused(again.failure.reason));
  if (again.value !== harness.digest)
    return Promise.resolve(
      refused(
        `the harness ${harness.path} has the digest ${again.value}, and ${harness.digest} is the one that was installed`,
      ),
    );
  return new Promise((settle) => {
    const started = spawnWithStops(() =>
      spawn(harness.path, [...args], {
        cwd: session.cwd,
        env: session.env,
        shell: false,
        stdio: "inherit",
      }),
    );
    if (!started.ok) {
      settle(started);
      return;
    }
    const { child, stopForwarding } = started.value;
    let ended = false;
    const end = (result: Started<number>) => {
      if (ended) return;
      ended = true;
      stopForwarding();
      settle(result);
    };
    child.on("error", (cause) => end(refused(unstartable(cause), { cause })));
    child.on("exit", (code, signal) =>
      end(ok(code ?? (signal === null ? 128 : signalExit(signal)))),
    );
  });
}
