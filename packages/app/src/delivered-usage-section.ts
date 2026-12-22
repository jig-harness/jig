// Scope: the Health card for what a delivered change used in inference: per
// stage, the median and range of tokens and calls over the merged pull requests
// whose every attempt stated complete counts, and how many those were. A Hub
// that does not know the read shows no card, and no figure is ever a zero
// that nobody counted.
import type {
  DeliverySpread,
  DeliveryStage,
  DeliveryStageFigures,
  HealthDeliveriesPayload,
} from "@jig/protocol/delivered-usage";
import { h, paint } from "./dom.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic, ViewerError } from "./protocol.ts";

const readMs = 60_000;
const unservedMs = 20 * readMs;
const DAYS = 14;
const captionId = "delivered-figures-caption";

const STAGE_NAMES: Readonly<Record<DeliveryStage, string>> = {
  pickup: "Pickup",
  repair: "Repair rounds",
  "follow-up": "Follow-ups",
  all: "Whole change",
};

const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

/** A median with its range, or a dash when no change had complete counts. */
export function spreadText(spread: DeliverySpread): string {
  if (spread === null) return "–";
  const { median, min, max } = spread;
  const range =
    min === max ? "" : ` (${compact.format(min)}–${compact.format(max)})`;
  return `${compact.format(median)}${range}`;
}

function stageRow(figures: DeliveryStageFigures): HTMLTableRowElement {
  return h(
    "tr",
    figures.stage === "all" ? "deliveries-all" : "",
    h("th", "", STAGE_NAMES[figures.stage]),
    h("td", "", `${figures.complete} of ${figures.deliveries}`),
    h("td", "", spreadText(figures.totalTokens)),
    h("td", "", spreadText(figures.outputTokens)),
    h(
      "td",
      "",
      spreadText(figures.modelCalls),
      figures.modelCalls !== null && figures.calledChanges < figures.complete
        ? ` · ${figures.calledChanges} of ${figures.complete}`
        : "",
    ),
  );
}

function table(payload: HealthDeliveriesPayload): HTMLTableElement {
  const head = h(
    "tr",
    "",
    ...["Stage", "Complete", "Tokens", "Output", "Calls"].map((name) =>
      h("th", "", name),
    ),
  );
  for (const cell of head.children) cell.setAttribute("scope", "col");
  const table = h(
    "table",
    "deliveries-table",
    h("thead", "", head),
    h("tbody", "", ...payload.stages.map(stageRow)),
  );
  table.setAttribute("aria-labelledby", captionId);
  return table;
}

function notes(payload: HealthDeliveriesPayload): HTMLElement[] {
  const all = payload.stages.find(({ stage }) => stage === "all");
  return [
    ...(all && all.complete < all.deliveries
      ? [
          h(
            "p",
            "muted",
            `${all.deliveries - all.complete} of ${all.deliveries} changes had an attempt without complete counts; they are left out of the figures.`,
          ),
        ]
      : []),
    ...(payload.beyondKept > 0
      ? [
          h(
            "p",
            "muted",
            `${payload.beyondKept} left out: an attempt began before the 28 days of evidence the Hub keeps.`,
          ),
        ]
      : []),
    ...(payload.withheld > 0
      ? [
          h(
            "p",
            "muted",
            `${payload.withheld} withheld: they rest on repositories outside your access.`,
          ),
        ]
      : []),
  ];
}

export class DeliveredUsageSection {
  readonly root = h("section", "health-card health-deliveries");
  readonly #headline = h("strong", "");
  readonly #status = h("p", "checking-text");
  readonly #caption = h(
    "p",
    "muted deliveries-caption",
    "Per delivered change: median (range) over those with complete counts",
  );
  readonly #scroller = h("div", "deliveries-scroll");
  readonly #notes = h("div", "deliveries-notes");
  readonly #viewer: LiveViewer;
  #scopeEpoch: number;
  #reading: AbortController | undefined;
  #payload: HealthDeliveriesPayload | undefined;
  #problem: string | undefined;
  /** Whether the Hub serves this read; an older one answers 404. */
  #served = true;
  #allowed = false;
  #readFrom = 0;

  constructor(viewer: LiveViewer) {
    this.#viewer = viewer;
    this.#scopeEpoch = viewer.state.scopeEpoch;
    this.#caption.id = captionId;
    this.#scroller.tabIndex = 0;
    this.#scroller.setAttribute("role", "region");
    this.#scroller.setAttribute("aria-label", "Delivered change figures");
    this.root.append(
      h(
        "div",
        "health-heading",
        h("h2", "", this.#headline, " tokens per delivered change"),
        h("span", "deliveries-window", `${DAYS} days`),
      ),
      this.#status,
      this.#caption,
      this.#scroller,
      this.#notes,
    );
    this.#render();
  }

  update(state: LiveState, allowed: boolean): void {
    this.#allowed = allowed;
    if (state.scopeEpoch !== this.#scopeEpoch) {
      this.#scopeEpoch = state.scopeEpoch;
      this.dispose();
      this.#payload = undefined;
      this.#problem = undefined;
      this.#served = true;
      this.#readFrom = 0;
    }
    const from = Math.max(this.#readFrom, this.#viewer.capacityFrom);
    if (
      allowed &&
      state.phase === "live" &&
      !this.#reading &&
      state.now >= from
    )
      void this.#read();
    this.#render();
  }

  dispose(): void {
    this.#reading?.abort();
    this.#reading = undefined;
  }

  async #read(): Promise<void> {
    const reading = new AbortController();
    this.#reading = reading;
    let nextMs = readMs;
    try {
      this.#payload = await this.#viewer.healthDeliveries(DAYS, reading.signal);
      this.#problem = undefined;
      this.#served = true;
    } catch (error) {
      if (reading.signal.aborted) return;
      if (error instanceof ViewerError && error.code === "not-found") {
        this.#payload = undefined;
        this.#problem = undefined;
        this.#served = false;
        nextMs = unservedMs;
      } else
        this.#problem = diagnostic(error, "Delivered changes unavailable.");
    }
    this.#reading = undefined;
    this.#readFrom = this.#viewer.state.now + nextMs;
    this.#render();
  }

  #render(): void {
    this.root.hidden = !this.#allowed || !this.#served;
    const payload = this.#payload;
    const all = payload?.stages.find(({ stage }) => stage === "all");
    this.#headline.textContent = all ? spreadText(all.totalTokens) : "Unknown";
    const status =
      this.#problem ?? (payload ? "" : "Loading delivered changes…");
    this.#status.textContent = status;
    this.#status.hidden = !status;
    this.#caption.hidden = this.#scroller.hidden = !payload;
    paint(this.#scroller, payload ? [table(payload)] : []);
    paint(this.#notes, payload ? notes(payload) : []);
  }
}
