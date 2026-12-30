// The Hub's side of a recovery log that runs in a process of its own. It is the
// log and the coordinator port the storage asks for, over the pipes of that
// process. A log process that is gone answers nothing, which the storage reads
// as `unavailable`.

import { strict as assert } from "node:assert";
import { resolve } from "node:path";
import { failure } from "../../../packages/hub/src/recovery-log/integrity.ts";
import type {
  HostedRecoveryLog,
  RecoveryCoordinatorPort,
  RecoveryFence,
  RecoveryResult,
} from "../../../packages/hub/src/recovery-log/port.ts";
import { decode, encode } from "./wire.ts";

const PROGRAM = resolve(import.meta.dir, "log-process.ts");

export type RemoteLog = HostedRecoveryLog & RecoveryCoordinatorPort;

const GONE = Symbol("the log process is gone");

export class LogProcess {
  private readonly child: Bun.Subprocess<"pipe", "pipe", "inherit">;
  private readonly lines: AsyncGenerator<string>;
  private turn: Promise<unknown> = Promise.resolve();
  readonly port: RemoteLog;

  private constructor(path: string, partitions: readonly string[]) {
    this.child = Bun.spawn(
      [process.execPath, PROGRAM, path, JSON.stringify(partitions)],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    );
    this.lines = linesOf(this.child.stdout);
    this.port = this.portOf();
  }

  static async start(path: string, partitions: readonly string[]) {
    const log = new LogProcess(path, partitions);
    const greeting = await log.read();
    if (greeting !== "ready") await log.stop();
    assert.equal(greeting, "ready", "the log process did not start");
    return log;
  }

  private async read(): Promise<unknown> {
    const line = await this.lines.next();
    return line.done ? GONE : decode(line.value);
  }

  private async send(value: unknown) {
    this.child.stdin.write(`${encode(value)}\n`);
    await this.child.stdin.flush();
  }

  /** One exchange at a time: the process answers in the order it is asked. */
  private exclusively<T>(run: () => Promise<T>): Promise<T> {
    const next = this.turn.then(run, run);
    this.turn = next.catch(() => undefined);
    return next;
  }

  /** What the process answers, or `unavailable` once it is gone. */
  private exchange(call: string, args: readonly unknown[]): Promise<unknown> {
    return this.exclusively(async () => {
      try {
        await this.send({ call, args });
      } catch {
        return failure("unavailable");
      }
      const answer = await this.read();
      return answer === GONE ? failure("unavailable") : answer;
    });
  }

  /** Ask for something only a test may do. */
  async ask(call: string, ...args: unknown[]): Promise<unknown> {
    return this.exchange(call, args);
  }

  async obligations(): Promise<number[]> {
    const seen = await this.ask("obligations");
    assert(Array.isArray(seen), "the log cannot be counted");
    return seen as number[];
  }

  async coordinator(): Promise<RecoveryFence> {
    const held = await this.port.readCoordinator("sample");
    assert(held.ok, "the log has no coordinator");
    return held.value;
  }

  private withCurrentFence<T>(
    fence: RecoveryFence,
    emit: () => T,
  ): Promise<RecoveryResult<T>> {
    return this.exclusively(async () => {
      try {
        await this.send({ call: "withCurrentFence", args: [fence] });
      } catch {
        return failure("unavailable");
      }
      const held = await this.read();
      if (held !== "held")
        return held === GONE
          ? failure("unavailable")
          : (held as RecoveryResult<T>);
      try {
        const value = emit();
        await this.send("done");
        const ended = await this.read();
        return ended === GONE
          ? failure("unavailable")
          : ({ ok: true, value } as const);
      } catch (error) {
        // The helper is waiting for its completion message after it grants the
        // fence.  Always release that exchange before exposing a callback error.
        try {
          await this.send("done");
          await this.read();
        } catch {
          // The original callback failure remains the useful error.
        }
        throw error;
      }
    });
  }

  private portOf(): RemoteLog {
    const remote =
      (call: string) =>
      (...args: unknown[]) =>
        this.exchange(call, args);
    const calls = {
      append: remote("append"),
      readTail: remote("readTail"),
      // Its answer is a function, which cannot cross the process boundary.
      checkPayloads: async () => undefined,
      readPartitions: remote("readPartitions"),
      addPartition: remote("addPartition"),
      readEvidence: remote("readEvidence"),
      readEvidencePrefix: remote("readEvidencePrefix"),
      storeEvidence: remote("storeEvidence"),
      readPurgeMarkers: remote("readPurgeMarkers"),
      purgeEvidence: remote("purgeEvidence"),
      recordRun: remote("recordRun"),
      readCoordinator: remote("readCoordinator"),
      readRun: remote("readRun"),
      readAuthorityGeneration: remote("readAuthorityGeneration"),
      advanceFence: remote("advanceFence"),
    };
    return {
      ...calls,
      withCurrentFence: (fence: RecoveryFence, emit: () => unknown) =>
        this.withCurrentFence(fence, emit),
    } as unknown as RemoteLog;
  }

  /** The signal that ended the process, once it has ended. */
  async ended() {
    await this.child.exited;
    return this.child.signalCode;
  }

  async stop() {
    this.child.kill("SIGKILL");
    await this.child.exited;
  }
}

async function* linesOf(stream: ReadableStream<Uint8Array>) {
  let rest = "";
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    yield* lines;
  }
}
