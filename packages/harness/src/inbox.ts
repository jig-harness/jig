// Scope: what reaches a session on standard input, in order: frames, the
// refusal that ends reading, and the end of the input. A stop signal
// cancels pending input and wakes the session so it can clean up.
import type { Readable } from "node:stream";
import { type Frame, FrameReader } from "./frames.ts";
import { errorName, type Refusal, refuse } from "./refusal.ts";
import { within } from "./time.ts";

export type Arrival =
  | { readonly on: "frame"; readonly frame: Frame }
  | { readonly on: "refused"; readonly refusal: Refusal }
  | { readonly on: "closed" }
  | { readonly on: "stopped" };

/** The signals that ask a program to stop. */
export const STOPS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

// Every frame has its own byte cap, so this also bounds the queued bytes.
const QUEUE_LIMIT = 32;

export class Inbox {
  private readonly waiting: Arrival[] = [];
  private wake: (() => void)[] = [];
  private readonly stream: Readable;
  private readonly reader: FrameReader;
  private readonly stopping = new AbortController();

  get signal(): AbortSignal {
    return this.stopping.signal;
  }

  get hasPartialFrame(): boolean {
    return this.reader.waiting !== 0;
  }

  /** Whether an arrival is already waiting to be taken. */
  get hasArrival(): boolean {
    return this.waiting.length > 0;
  }

  private terminal = false;
  private cancelled = false;
  private readonly stopped = (): void => {
    if (this.cancelled) return;
    this.cancelled = true;
    this.stopping.abort();
    this.waiting.length = 0;
    this.terminal = false;
    this.put({ on: "stopped" });
  };

  /** `first` caps the first frame. */
  constructor(stream: Readable, first: number) {
    this.stream = stream;
    const reader = new FrameReader(first);
    this.reader = reader;
    stream.on("data", (chunk: Uint8Array) => {
      for (const frame of reader.push(chunk)) {
        if (this.terminal) break;
        this.put(
          frame.ok
            ? { on: "frame", frame: frame.value }
            : { on: "refused", refusal: frame },
        );
      }
    });
    stream.once("end", () => {
      const end = reader.end();
      this.put(end.ok ? { on: "closed" } : { on: "refused", refusal: end });
    });
    // A failed input is no end the caller chose: what it was carrying is refused.
    stream.once("error", (error) => {
      this.put({
        on: "refused",
        refusal: refuse(
          "dependency-unavailable",
          `standard input failed (${errorName(error)})`,
        ),
      });
    });
    for (const stop of STOPS) process.on(stop, this.stopped);
  }

  /** Resolves once something is there to take. */
  async arrived(): Promise<"arrived"> {
    if (this.waiting.length === 0)
      await new Promise<void>((resolve) => this.wake.push(resolve));
    return "arrived";
  }

  take(): Arrival | undefined {
    const arrival = this.waiting.shift();
    if (!this.terminal && this.waiting.length === 0) this.stream.resume();
    return arrival;
  }

  /** The next arrival, or undefined when none came within `ms`. */
  async next(ms: number): Promise<Arrival | undefined> {
    await within(ms, this.arrived(), "late");
    return this.take();
  }

  /** Closes the input boundary while keeping stop handling for the final write. */
  seal(): void {
    this.terminal = true;
    this.stream.pause();
  }

  /** Stops reading, so the process can end while its input is still open, and leaves signals to their usual effect. */
  close(): void {
    for (const stop of STOPS) process.off(stop, this.stopped);
    this.stream.destroy();
  }

  private put(arrival: Arrival): void {
    if (this.terminal) return;
    if (this.waiting.length >= QUEUE_LIMIT) {
      arrival = {
        on: "refused",
        refusal: refuse("invalid-request", "too many queued input frames"),
      };
      this.waiting.length = 0;
    }
    this.terminal = arrival.on !== "frame";
    this.waiting.push(arrival);
    this.stream.pause();
    const woken = this.wake;
    this.wake = [];
    for (const resolve of woken) resolve();
  }
}
