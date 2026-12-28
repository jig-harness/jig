import {
  canReadHealthStall,
  type HealthStall,
} from "@jig/protocol/health-stall";
import { h } from "./dom.ts";
import { reported } from "./health-model.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic, ViewerError } from "./protocol.ts";

const readMs = 30_000;
const unservedMs = 20 * readMs;

function summary(pause: HealthStall | null): string {
  if (!pause) return "No long pauses recorded in the last hour.";
  const { name, milliseconds, rows, bytes } = pause;
  return `Longest in the last hour · ${name} · ${reported(milliseconds)} ms · ${reported(rows)} rows · ${reported(bytes)} bytes read`;
}

export class HealthStallSection {
  readonly #detail = h("p");
  readonly root = h(
    "section",
    "health-card health-stall",
    h("h2", "", "Event loop pauses"),
    this.#detail,
  );
  readonly #viewer: LiveViewer;
  #scopeEpoch: number;
  #reading: AbortController | undefined;
  #readFrom = 0;

  constructor(viewer: LiveViewer) {
    this.#viewer = viewer;
    this.#scopeEpoch = viewer.state.scopeEpoch;
    this.root.hidden = true;
  }

  update({ authority, now, phase, scopeEpoch }: LiveState): void {
    const allowed = authority !== undefined && canReadHealthStall(authority);
    const connected = phase === "live" || phase === "catching-up";
    if (!allowed || !connected || scopeEpoch !== this.#scopeEpoch) {
      this.#scopeEpoch = scopeEpoch;
      this.dispose();
      this.#readFrom = 0;
      this.#detail.textContent = "";
    }
    this.#show(allowed && phase === "live");
    const from = Math.max(this.#readFrom, this.#viewer.capacityFrom);
    if (allowed && phase === "live" && !this.#reading && now >= from)
      void this.#read();
  }

  dispose(): void {
    this.#reading?.abort();
    this.#reading = undefined;
  }

  #show(live: boolean): void {
    this.root.hidden = !live || !this.#detail.textContent;
  }

  async #read(): Promise<void> {
    const reading = new AbortController();
    this.#reading = reading;
    let nextMs = readMs;
    let details: string;
    try {
      const { worst } = await this.#viewer.healthStall(reading.signal);
      details = summary(worst);
    } catch (error) {
      if (
        error instanceof ViewerError &&
        (error.code === "not-found" || error.code === "outside-scope")
      ) {
        details = "";
        nextMs = unservedMs;
      } else {
        details = diagnostic(error, "Pause measurements are unavailable.");
      }
    }
    if (reading.signal.aborted) return;
    this.#reading = undefined;
    const { now, phase } = this.#viewer.state;
    this.#readFrom = now + nextMs;
    this.#detail.textContent = details;
    this.#show(phase === "live");
  }
}
