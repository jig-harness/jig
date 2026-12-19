// Scope: what reaches a session on standard input, in order: frames, the
// refusal that ends reading, and the end of the input. A signal to stop is
// the same as the input ending: nobody is left to answer. However often it
// comes, it never ends the harness before what it started has ended.
import type { Readable } from "node:stream";
import { type Frame, FrameReader } from "./frames.ts";
import { errorName, type Refusal, refuse } from "./refusal.ts";
import { within } from "./time.ts";

export type Arrival =
  | { readonly on: "frame"; readonly frame: Frame }
  | { readonly on: "refused"; readonly refusal: Refusal }
  | { readonly on: "closed" };

/** The signals that ask a program to stop. */
export const STOPS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

export class Inbox {
  private readonly waiting: Arrival[] = [];
  private wake: (() => void)[] = [];
  private readonly stream: Readable;
  private readonly stopped = (): void => this.put({ on: "closed" });

  /** `first` caps the first frame. */
  constructor(stream: Readable, first: number) {
    this.stream = stream;
    const reader = new FrameReader(first);
    stream.on("data", (chunk: Uint8Array) => {
      for (const frame of reader.push(chunk))
        this.put(
          frame.ok
            ? { on: "frame", frame: frame.value }
            : { on: "refused", refusal: frame },
        );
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
    return this.waiting.shift();
  }

  /** The next arrival, or undefined when none came within `ms`. */
  async next(ms: number): Promise<Arrival | undefined> {
    await within(ms, this.arrived(), "late");
    return this.take();
  }

  /** Stops reading, so the process can end while its input is still open, and leaves signals to their usual effect. */
  close(): void {
    for (const stop of STOPS) process.off(stop, this.stopped);
    this.stream.destroy();
  }

  private put(arrival: Arrival): void {
    this.waiting.push(arrival);
    const woken = this.wake;
    this.wake = [];
    for (const resolve of woken) resolve();
  }
}
