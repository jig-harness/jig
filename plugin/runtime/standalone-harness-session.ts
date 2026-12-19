/**
 * Starting the verified standalone harness: its environment, the handshake
 * that must succeed first, and the invocation the caller asked for. Every
 * start names the binary by its absolute path and passes the arguments as a
 * list, so no shell reads them and `PATH` is not searched.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { attempt, failed, ok, type Outcome } from "../shared/outcome.ts";
import { type Infer, matches, s } from "../shared/shapes.ts";
import {
  DIGEST,
  PROTOCOL_VERSION,
  type VerifiedHarness,
} from "./standalone-harness-release.ts";

/** The most a handshake frame holds, its newline included. */
const FRAME_BYTES = 16 * 1024;
/** How long the harness has to answer the handshake and end that session. */
export const HANDSHAKE_MS = 2_000;
const NEWLINE = 10;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * The variables that make a program load code its release does not hold: the
 * dynamic loader's (`LD_*`, `DYLD_*`) and the ones Bun and Node read. A
 * compiled Bun program still preloads what `BUN_OPTIONS` names, and with
 * `BUN_BE_BUN=1` it is plain Bun and not the harness at all.
 */
const LOADER_VARIABLE = /^(?:BUN_|LD_|DYLD_|NODE_OPTIONS$|NODE_PATH$)/;

type Started<T> = Outcome<T, "version-incompatible">;

const refused = (reason: string, cause?: unknown): Started<never> =>
  failed("version-incompatible", reason, cause);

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

/** What one handshake session came to: what it printed and its exit code, or why it was cut short. */
type Exchange =
  | { cut: string; cause?: unknown }
  | { cut: null; stdout: Buffer; code: number | null };

/**
 * One `jig stdio` session that sends `frame` and collects the answer. Its
 * standard input stays open until a whole line has come back, then closes,
 * which ends the session. Past the deadline or the frame limit the session
 * is killed. Its diagnostics go straight to the launcher's standard error.
 */
function exchange(
  binary: string,
  frame: string,
  session: Session,
): Promise<Exchange> {
  return new Promise((settle) => {
    const child = spawn(binary, ["stdio"], {
      cwd: session.cwd,
      env: session.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "inherit"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    const end = (result: Exchange) => {
      clearTimeout(deadline);
      child.kill("SIGKILL");
      child.stdout.destroy();
      settle(result);
    };
    const deadline = setTimeout(
      () =>
        end({
          cut: `the harness did not complete the handshake within ${session.handshakeMs / 1000} s`,
        }),
      session.handshakeMs,
    );
    child.on("error", (cause) =>
      end({ cut: "the harness could not be started", cause }),
    );
    child.on("close", (code) =>
      end({ cut: null, stdout: Buffer.concat(chunks), code }),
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
      if (chunk.includes(NEWLINE)) child.stdin.end();
    });
    // A harness that ends before it reads closes the pipe; its exit says so.
    child.stdin.on("error", () => undefined);
    child.stdin.write(frame);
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

/** Asks the harness to confirm it is the one that was checked, before it gets any work. */
export async function handshake(
  harness: VerifiedHarness,
  session: Session,
): Promise<Started<true>> {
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
  if (result.cut !== null) return refused(result.cut, result.cause);
  const reply = oneFrame(result.stdout);
  if (matches(REFUSAL, reply))
    return refused(
      `the harness refused the handshake (${reply.payload.code}): ${reply.payload.reason}`,
    );
  if (!matches(REPLY, reply))
    return refused("the harness did not answer the handshake with its reply");
  if (result.code !== 0)
    return refused(
      `the harness ended the handshake with exit ${result.code ?? "by a signal"}`,
    );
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
  return new Promise((settle) => {
    const child = spawn(harness.path, [...args], {
      cwd: session.cwd,
      env: session.env,
      shell: false,
      stdio: "inherit",
    });
    const forward = (signal: NodeJS.Signals) => {
      child.kill(signal);
    };
    const end = (result: Started<number>) => {
      for (const signal of STOP_SIGNALS) process.off(signal, forward);
      settle(result);
    };
    for (const signal of STOP_SIGNALS) process.on(signal, forward);
    child.on("error", (cause) =>
      end(refused("the harness could not be started", cause)),
    );
    child.on("exit", (code, signal) =>
      end(ok(code ?? 128 + (signal === null ? 0 : constants.signals[signal]))),
    );
  });
}
