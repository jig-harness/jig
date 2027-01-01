// Scope: the Health card for how much input the models read back from their
// prompt cache, by the model a run used most, and how often a run lost its
// cache. A Hub without the read shows no card, a narrower scope never sees it,
// and a figure nobody stated is a dash, never a zero.
import type {
  HealthCachingPayload,
  ModelCaching,
} from "@jig/protocol/cache-use";
import { h, paint } from "./dom.ts";
import { reported } from "./health-model.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic, ViewerError } from "./protocol.ts";

const readMs = 60_000;
const unservedMs = 20 * readMs;
const captionId = "caching-figures-caption";
const NONE = "–";

const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

/** The part of the input that came from the cache. Rounded down, so that only
 * input that was all cached reads 100%. */
export function cachedShare(
  models: readonly Pick<ModelCaching, "cachedTokens" | "freshTokens">[],
): string {
  let cached = 0;
  let all = 0;
  for (const { cachedTokens, freshTokens } of models) {
    cached += cachedTokens;
    all += cachedTokens + freshTokens;
  }
  return all === 0 ? NONE : `${Math.floor((cached / all) * 1_000) / 10}%`;
}

const covering = (part: number, whole: number) =>
  part < whole ? ` · ${reported(part)} of ${reported(whole)}` : "";

function freshPerCall(one: ModelCaching): string {
  if (one.calls === 0) return NONE;
  const each = compact.format(Math.round(one.calledFreshTokens / one.calls));
  return `${each}${covering(one.calledRuns, one.statedRuns)}`;
}

function lost(one: ModelCaching): string {
  if (one.watchedRuns === 0) return NONE;
  if (one.losses === 0) return `0${covering(one.watchedRuns, one.statedRuns)}`;
  return `${reported(one.losses)} in ${reported(one.losingRuns)} of ${reported(one.watchedRuns)}`;
}

function row(one: ModelCaching): HTMLTableRowElement {
  const name = h("th", "", one.model, h("small", "", one.provider));
  name.setAttribute("scope", "row");
  return h(
    "tr",
    "",
    name,
    h(
      "td",
      "",
      one.statedRuns < one.runs
        ? `${reported(one.statedRuns)} of ${reported(one.runs)}`
        : reported(one.runs),
    ),
    h("td", "", cachedShare([one])),
    h("td", "", freshPerCall(one)),
    h("td", "", lost(one)),
  );
}

function table({ models }: HealthCachingPayload): HTMLTableElement {
  const head = h(
    "tr",
    "",
    ...["Model", "Runs", "From cache", "New per call", "Cache lost"].map(
      (name) => h("th", "", name),
    ),
  );
  for (const cell of head.children) cell.setAttribute("scope", "col");
  const table = h(
    "table",
    "caching-table",
    h("thead", "", head),
    h("tbody", "", ...models.map(row)),
  );
  table.setAttribute("aria-labelledby", captionId);
  return table;
}

function notes({ models, modelsLeftOut }: HealthCachingPayload) {
  const said = [
    ...(models.some(({ losses }) => losses > 0)
      ? [
          "Cache lost: how often, in how many of the runs that counted it. It happens when a run waits longer than the provider keeps its prompt, or when the start of that prompt changes.",
        ]
      : []),
    ...(models.some(({ runs, statedRuns }) => statedRuns < runs)
      ? ["Runs that did not state their cache reads are left out."]
      : []),
    ...(modelsLeftOut > 0
      ? [`Models with less input, not listed: ${reported(modelsLeftOut)}`]
      : []),
  ];
  return said.map((text) => h("p", "muted", text));
}

export class CachingSection {
  readonly root = h("section", "health-card health-caching");
  readonly #headline = h("strong", "");
  readonly #status = h("p", "checking-text");
  readonly #caption = h(
    "p",
    "muted caching-caption",
    "Input that the provider still held costs a fraction of new input. A run counts under the model it used most.",
  );
  readonly #scroller = h("div", "caching-scroll");
  readonly #notes = h("div", "caching-notes");
  readonly #viewer: LiveViewer;
  #scopeEpoch: number;
  #reading: AbortController | undefined;
  #payload: HealthCachingPayload | undefined;
  #problem: string | undefined;
  #readFrom = 0;

  constructor(viewer: LiveViewer) {
    this.#viewer = viewer;
    this.#scopeEpoch = viewer.state.scopeEpoch;
    this.#caption.id = captionId;
    this.#scroller.tabIndex = 0;
    this.#scroller.setAttribute("role", "region");
    this.#scroller.setAttribute("aria-label", "Prompt cache figures");
    this.root.append(
      h(
        "div",
        "health-heading",
        h("h2", "", this.#headline, " of input read from cache"),
        h("span", "caching-window", "7 days"),
      ),
      this.#status,
      this.#caption,
      this.#scroller,
      this.#notes,
    );
    this.root.hidden = true;
  }

  update(state: LiveState, allowed: boolean): void {
    if (state.scopeEpoch !== this.#scopeEpoch) {
      this.#scopeEpoch = state.scopeEpoch;
      this.dispose();
      this.#payload = undefined;
      this.#problem = undefined;
      this.#readFrom = 0;
    }
    const wanted = allowed && state.authority?.fleetScope === "all";
    const from = Math.max(this.#readFrom, this.#viewer.capacityFrom);
    if (wanted && state.phase === "live" && !this.#reading && state.now >= from)
      void this.#read();
    this.#render(wanted);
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
      this.#payload = await this.#viewer.healthCaching(reading.signal);
      this.#problem = undefined;
    } catch (error) {
      if (reading.signal.aborted) return;
      if (error instanceof ViewerError && error.code === "not-found") {
        this.#payload = undefined;
        this.#problem = undefined;
        nextMs = unservedMs;
      } else
        this.#problem = diagnostic(error, "Prompt cache figures unavailable.");
    }
    if (reading.signal.aborted) return;
    this.#reading = undefined;
    this.#readFrom = this.#viewer.state.now + nextMs;
    this.#render(true);
  }

  #render(wanted: boolean): void {
    const payload = this.#payload;
    const isEmpty = !payload || payload.withheld || !payload.models.length;
    this.root.hidden = !wanted || (isEmpty && !this.#problem);
    this.#headline.textContent = isEmpty
      ? "Unknown share"
      : cachedShare(payload.models);
    this.#status.textContent = this.#problem ?? "";
    this.#status.hidden = !this.#problem;
    this.#caption.hidden = this.#scroller.hidden = isEmpty;
    paint(this.#scroller, isEmpty ? [] : [table(payload)]);
    paint(this.#notes, isEmpty ? [] : notes(payload));
  }
}
