// Scope: review-rounds plot for one pull request on the Work detail view.
// Calls the additive `work.rounds` read; degrades cleanly on older Hubs (404),
// distinguishes measured zero from unread gaps, and names withheld/withdrawn
// rounds without shrinking or fabricating values.
import {
  MAX_WORK_ROUNDS,
  type RoundMeasuredCount,
  type WorkRound,
  type WorkRoundsPayload,
} from "@jig/protocol/work-rounds";
import { h, paint } from "./dom.ts";
import { icon } from "./icons.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic, ViewerError } from "./protocol.ts";

const SVG_NS = "http://www.w3.org/2000/svg";
const utcDate = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const readMs = 60_000;
const CAPTION = "× Failed  ◆ Conflict  · None  ? Unread, withheld or withdrawn";
const KEY_COMMENTS = "New comments";
const KEY_OPEN = "Still open";
const KEY_UNKNOWN = "Open status unknown";
const KEY_THREADS = "Open threads at round";
const truncatedNote = (shown: number, total: number) =>
  `Showing latest ${shown} of ${total} rounds.`;
const keptNote = (keptFromMs: number) =>
  `Rounds before ${utcDate.format(keptFromMs)} UTC are no longer kept.`;
const WITHHELD_NOTE =
  "Some rounds rest on work outside your grant and are withheld.";
const WITHDRAWN_NOTE =
  "Some rounds were withdrawn after evidence retention or purge.";
const READ_LATER_NOTE =
  "Some rounds were read from GitHub after they ended. Comments deleted before then are missing.";
const unservedMs = 10 * readMs;

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  text?: string,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs))
    el.setAttribute(key, String(value));
  if (text !== undefined) el.textContent = text;
  return el;
}

function formatCount(
  value: RoundMeasuredCount,
  unit: string,
  plural = `${unit}s`,
): string {
  switch (value.kind) {
    case "measured":
      return `${value.count} ${value.count === 1 ? unit : plural}`;
    case "absent":
      return `Unread ${plural}`;
    case "withheld":
      return `${plural[0]?.toUpperCase() ?? ""}${plural.slice(1)} withheld`;
    case "withdrawn":
      return `${plural[0]?.toUpperCase() ?? ""}${plural.slice(1)} withdrawn`;
  }
}

function formatBuild(value: RoundMeasuredCount): string {
  switch (value.kind) {
    case "measured":
      return value.count > 0
        ? `${value.count} failed ${value.count === 1 ? "check" : "checks"}`
        : "Checks passed";
    case "absent":
      return "Checks unknown";
    case "withheld":
      return "Checks withheld";
    case "withdrawn":
      return "Checks withdrawn";
  }
}

function formatConflict(value: RoundMeasuredCount): string {
  switch (value.kind) {
    case "measured":
      return value.count > 0 ? "Merge conflict" : "No conflict";
    case "absent":
      return "Conflict unknown";
    case "withheld":
      return "Conflict withheld";
    case "withdrawn":
      return "Conflict withdrawn";
  }
}

function commentSummary(rounds: readonly WorkRound[]): string {
  if (rounds.some((r) => r.newComments.kind === "withheld"))
    return "Some rounds withheld";
  if (rounds.some((r) => r.newComments.kind === "withdrawn"))
    return "Some rounds withdrawn";
  const measured = rounds.filter(
    (
      r,
    ): r is WorkRound & { newComments: { kind: "measured"; count: number } } =>
      r.newComments.kind === "measured",
  );
  if (measured.length === 0) return "Review comments unread";
  const total = measured.reduce((sum, r) => sum + r.newComments.count, 0);
  const gap = measured.length < rounds.length ? " (partial)" : "";
  return `${total} ${total === 1 ? "comment" : "comments"}${gap}`;
}

function markerGlyph(
  value: RoundMeasuredCount,
  positiveGlyph: string,
): { readonly glyph: string; readonly cls: string } {
  if (value.kind === "measured")
    return value.count > 0
      ? {
          glyph: positiveGlyph,
          cls: positiveGlyph === "×" ? "wr-fail" : "wr-warn",
        }
      : { glyph: "·", cls: "wr-ok" };
  // Unread, withheld and withdrawn all look unknown: never passed or failed.
  return { glyph: "?", cls: "wr-muted" };
}

interface PlotGeom {
  readonly n: number;
  readonly w: number;
  readonly x: (i: number) => number;
  readonly y: (v: number) => number;
  /** Where the selected round's number stands. */
  readonly selectedLabelX: number;
}

function openStatusUnknown(round: WorkRound): boolean {
  return (
    round.newComments.kind === "measured" &&
    round.newComments.count > 0 &&
    round.openComments?.kind !== "measured"
  );
}

function appendCommentBar(
  svg: SVGSVGElement,
  r: WorkRound,
  cx: number,
  barW: number,
  selected: boolean,
  y: (v: number) => number,
): void {
  if (r.newComments.kind === "measured") {
    const hPx = Math.max(2, 121 - y(r.newComments.count));
    const count = r.newComments.count;
    const open = r.openComments;
    const openHeight =
      open?.kind === "measured" && count > 0
        ? (hPx * Math.min(count, open.count)) / count
        : 0;
    const rect = (bottom: number, height: number, kind: string) =>
      svgEl("rect", {
        x: cx - barW / 2,
        y: bottom - height,
        width: barW,
        height,
        class: `wr-bar${selected ? " wr-bar-active" : ""}${kind}`,
        ...(kind === " wr-bar-open" && {
          "stroke-dasharray": "2 1",
          "vector-effect": "non-scaling-stroke",
        }),
      });
    if (hPx > openHeight)
      svg.append(
        rect(
          121,
          hPx - openHeight,
          openStatusUnknown(r) ? " wr-bar-unknown" : "",
        ),
      );
    if (openHeight > 0)
      svg.append(rect(121 - (hPx - openHeight), openHeight, " wr-bar-open"));
    return;
  }
  svg.append(svgEl("text", { x: cx, y: 112, class: "wr-mark wr-muted" }, "?"));
}

/** Round numbers stand at least this far apart, at the phone's label size. */
const labelGap = 30;
const labelSteps = [1, 2, 5, 10, 20, 50, 100];

/** A number at the right edge stays whole inside the plot. */
function labelX(cx: number, round: number): number {
  return Math.min(cx, 390 - String(round).length * 4.5);
}

function appendRoundColumn(
  svg: SVGSVGElement,
  r: WorkRound,
  i: number,
  selectedIndex: number,
  geom: PlotGeom,
  onSelect: (index: number) => void,
): void {
  const cx = geom.x(i);
  const selected = i === selectedIndex;
  const step = labelSteps.find((s) => s * geom.w >= labelGap) ?? 500;
  const x = labelX(cx, r.round);
  const nearSelected = Math.abs(x - geom.selectedLabelX) < labelGap;
  if (selected || (r.round % step === 0 && !nearSelected))
    svg.append(
      svgEl(
        "text",
        {
          x,
          y: 16,
          class: selected ? "wr-round-num wr-selected" : "wr-round-num",
        },
        String(r.round),
      ),
    );
  appendCommentBar(svg, r, cx, Math.min(30, geom.w * 0.7), selected, geom.y);
  const build = markerGlyph(r.failures, "×");
  svg.append(
    svgEl(
      "text",
      { x: cx, y: 146, class: `wr-mark ${build.cls}` },
      build.glyph,
    ),
  );
  const conflict = markerGlyph(r.conflicts, "◆");
  svg.append(
    svgEl(
      "text",
      { x: cx, y: 172, class: `wr-mark ${conflict.cls}` },
      conflict.glyph,
    ),
  );
  const hit = svgEl("rect", {
    x: cx - geom.w / 2,
    y: 0,
    width: geom.w,
    height: 183,
    class: "wr-hit",
  });
  hit.addEventListener("click", () => onSelect(i));
  svg.append(hit);
}

function appendThreadPoint(
  svg: SVGSVGElement,
  rounds: readonly WorkRound[],
  i: number,
  geom: PlotGeom,
): void {
  const r = rounds[i];
  if (!r) return;
  const cx = geom.x(i);
  if (r.openThreads.kind !== "measured") {
    svg.append(svgEl("text", { x: cx, y: 66, class: "wr-mark wr-muted" }, "?"));
    return;
  }
  const prev = i > 0 ? rounds[i - 1] : undefined;
  if (prev?.openThreads.kind === "measured")
    svg.append(
      svgEl("line", {
        x1: geom.x(i - 1),
        y1: geom.y(prev.openThreads.count),
        x2: cx,
        y2: geom.y(r.openThreads.count),
        class: "wr-thread-line",
      }),
    );
  svg.append(
    svgEl("circle", {
      cx,
      cy: geom.y(r.openThreads.count),
      r: 3,
      class: "wr-thread-dot",
    }),
  );
}

function buildPlot(
  rounds: readonly WorkRound[],
  selectedIndex: number,
  onSelect: (index: number) => void,
): SVGSVGElement {
  const n = rounds.length;
  const peak = Math.max(
    4,
    ...rounds.map((r) =>
      r.newComments.kind === "measured" ? r.newComments.count : 0,
    ),
    ...rounds.map((r) =>
      r.openThreads.kind === "measured" ? r.openThreads.count : 0,
    ),
  );
  const w = 330 / n;
  const x = (i: number) => 60 + (i + 0.5) * w;
  const geom: PlotGeom = {
    n,
    w,
    x,
    y: (v) => 121 - (v * 93) / peak,
    selectedLabelX: labelX(x(selectedIndex), rounds[selectedIndex]?.round ?? 0),
  };
  const svg = svgEl("svg", {
    viewBox: "0 0 390 186",
    role: "img",
    "aria-label": `Review rounds chart across ${n} ${n === 1 ? "round" : "rounds"}`,
    class: "wr-svg",
  });
  svg.append(
    svgEl("rect", {
      x: geom.x(selectedIndex) - Math.min(26, w / 2),
      y: 0,
      width: Math.min(52, w),
      height: 183,
      rx: 4,
      class: "wr-active-band",
    }),
  );
  for (const v of [0, Math.round(peak / 2), peak]) {
    svg.append(svgEl("path", { d: `M60 ${geom.y(v)}H390`, class: "wr-grid" }));
    svg.append(
      svgEl("text", { x: 48, y: geom.y(v) + 4, class: "wr-axis" }, String(v)),
    );
  }
  svg.append(svgEl("text", { x: 0, y: 146, class: "wr-row-label" }, "Build"));
  svg.append(
    svgEl("text", { x: 0, y: 172, class: "wr-row-label" }, "Conflict"),
  );
  for (let i = 0; i < n; i++) {
    const r = rounds[i];
    if (r) appendRoundColumn(svg, r, i, selectedIndex, geom, onSelect);
  }
  for (let i = 0; i < n; i++) appendThreadPoint(svg, rounds, i, geom);
  return svg;
}

/** A known outcome has its mark's colour; one that is not known has none. */
function outcomeClass(value: RoundMeasuredCount, found: string): string {
  if (value.kind !== "measured") return "";
  return value.count > 0 ? found : "wr-passed";
}

function readingNodes(round: WorkRound): (Node | string)[] {
  const open = round.openComments;
  const status =
    open?.kind === "measured"
      ? `${open.count} still open`
      : openStatusUnknown(round)
        ? "Open status unknown"
        : undefined;
  return [
    h("b", "", formatCount(round.newComments, "new comment")),
    status ? ` (${status})` : "",
    " · ",
    h("b", "", formatCount(round.openThreads, "open thread")),
    h("br"),
    h(
      "span",
      outcomeClass(round.failures, "wr-fail"),
      formatBuild(round.failures),
    ),
    " · ",
    h(
      "span",
      outcomeClass(round.conflicts, "wr-warn"),
      formatConflict(round.conflicts),
    ),
  ];
}

function roundKey(rounds: readonly WorkRound[]): HTMLElement {
  const hasOpenComments = rounds.some(
    ({ openComments }) => openComments?.kind === "measured",
  );
  return h(
    "div",
    "wr-key",
    h("span", "wr-key-comments", KEY_COMMENTS),
    hasOpenComments && h("span", "wr-key-open", KEY_OPEN),
    rounds.some(openStatusUnknown) && h("span", "wr-key-unknown", KEY_UNKNOWN),
    h("span", "wr-key-threads", KEY_THREADS),
  );
}

// The protocol caps the number of returned rows, while counts and round
// numbers can reach the largest safe integer.
const MAX_COUNT = Number.MAX_SAFE_INTEGER;
const MAX_MEASURED = { kind: "measured", count: MAX_COUNT } as const;
const WORST_HEAD_TITLE = `${MAX_WORK_ROUNDS} kept rounds`;
const WORST_HEAD_SUMMARY = `${MAX_WORK_ROUNDS * MAX_COUNT} comments (partial)`;
// Aug 28 UTC is among the widest formatted month/day pairs in en-US.
const WORST_NOTE = [
  truncatedNote(MAX_WORK_ROUNDS, MAX_COUNT),
  keptNote(Date.UTC(2026, 7, 28)),
  WITHHELD_NOTE,
  WITHDRAWN_NOTE,
  READ_LATER_NOTE,
].join(" ");
const WORST_STEP = `Round ${MAX_COUNT} of ${MAX_WORK_ROUNDS} · 0000000`;
const WORST_READING_TOP = `${formatCount(MAX_MEASURED, "new comment")} (${MAX_COUNT} still open) · ${formatCount(MAX_MEASURED, "open thread")}`;
const WORST_READING_BOTTOM = `${formatBuild(MAX_MEASURED)} · ${formatConflict({ kind: "withdrawn", atMs: 0 })}`;

function sized(className: string, text: string): HTMLElement {
  const el = h("span", className);
  el.dataset.text = text;
  return el;
}

/** Reserves the tallest shape a nonempty rounds panel can take while loading
 * and while nonempty rounds are shown, so notes, legends, and readings never
 * move what stands below. Text lives in CSS `content` via `data-text` so
 * hidden labels stay out of DOM queries, `textContent`, and screen readers. */
function roundsSizer(className: string): HTMLElement {
  const note = h("div", "wr-sizer-note");
  note.dataset.text = WORST_NOTE;
  const caption = h("div", "wr-sizer-caption");
  caption.dataset.text = CAPTION;
  const sizer = h(
    "div",
    className,
    h(
      "div",
      "wr-sizer-head",
      sized("wr-sizer-title", WORST_HEAD_TITLE),
      sized("wr-sizer-summary", WORST_HEAD_SUMMARY),
    ),
    note,
    h(
      "div",
      "wr-sizer-key",
      sized("", KEY_COMMENTS),
      sized("", KEY_OPEN),
      sized("", KEY_UNKNOWN),
      sized("", KEY_THREADS),
    ),
    h("div", "wr-plot-wrap wr-sizer-plot"),
    caption,
    h(
      "div",
      "wr-sizer-step",
      h("span", "wr-sizer-btn"),
      sized("wr-sizer-label", WORST_STEP),
      h("span", "wr-sizer-btn"),
    ),
    h(
      "div",
      "wr-sizer-reading",
      sized("wr-sizer-reading-row", WORST_READING_TOP),
      sized("wr-sizer-reading-row", WORST_READING_BOTTOM),
    ),
  );
  sizer.setAttribute("aria-hidden", "true");
  return sizer;
}

export class WorkRoundsSection {
  readonly root = h("section", "wr-section");
  readonly #viewer: LiveViewer;
  readonly #reading = h("div", "wr-reading");
  #workId: string | undefined;
  #scopeEpoch: number;
  #selectedIndex: number | undefined;
  #inflight: AbortController | undefined;
  #payload: WorkRoundsPayload | undefined;
  #problem: string | undefined;
  #unserved = false;
  #readFrom = 0;

  constructor(viewer: LiveViewer) {
    this.#viewer = viewer;
    this.#scopeEpoch = viewer.state.scopeEpoch;
    this.#reading.setAttribute("aria-live", "polite");
    this.root.tabIndex = -1;
    this.root.hidden = true;
  }

  /** `_rounds` is retained for callers that pass the row's summary; the first
   * read reserves room for the tallest valid nonempty panel regardless. */
  update(
    state: LiveState,
    workId: string | undefined,
    _rounds?: { readonly count: number; readonly keptFromMs?: number },
  ): void {
    this.root.hidden = !workId;
    if (!workId) {
      this.#forget();
      this.#workId = undefined;
      return;
    }
    if (workId !== this.#workId || state.scopeEpoch !== this.#scopeEpoch) {
      this.#workId = workId;
      this.#scopeEpoch = state.scopeEpoch;
      this.#forget();
    }
    if (
      state.phase === "live" &&
      !this.#inflight &&
      state.now >= this.#readFrom
    )
      void this.#load(workId);
    this.#render(state);
  }

  dispose(): void {
    this.#inflight?.abort();
    this.#inflight = undefined;
  }

  #forget(): void {
    this.dispose();
    this.#payload = undefined;
    this.#selectedIndex = undefined;
    this.#problem = undefined;
    this.#unserved = false;
    this.#readFrom = 0;
  }

  async #load(workId: string): Promise<void> {
    const controller = new AbortController();
    this.#inflight = controller;
    let nextMs = readMs;
    try {
      const payload = await this.#viewer.workRounds(workId, controller.signal);
      if (controller.signal.aborted || this.#workId !== workId) return;
      this.#payload = payload;
      this.#problem = undefined;
      this.#unserved = false;
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ViewerError && error.code === "not-found") {
        this.#payload = undefined;
        this.#problem = undefined;
        this.#unserved = true;
        nextMs = unservedMs;
      } else if (this.#viewer.state.phase !== "live") nextMs = 0;
      else this.#problem = diagnostic(error, "Review rounds unavailable.");
    }
    this.#inflight = undefined;
    const { state } = this.#viewer;
    // A first read the feed's drop cut short answered nothing: it stays the
    // first read, so the retry once live again still holds the rounds' room.
    if (nextMs > 0 || this.#readFrom > 0) this.#readFrom = state.now + nextMs;
    this.#render(state);
  }

  #step(index: number, from?: "prev" | "next"): void {
    const rounds = this.#payload?.rounds;
    if (!rounds || index < 0 || index >= rounds.length) return;
    this.#selectedIndex = index;
    this.#render(this.#viewer.state);
    if (rounds.length > 1) {
      const handoff =
        from === "prev" && index === 0
          ? "wr-next"
          : from === "next" && index === rounds.length - 1
            ? "wr-prev"
            : undefined;
      if (handoff)
        this.root
          .querySelector<HTMLElement>(`button[data-focus='${handoff}']`)
          ?.focus({ preventScroll: true });
    }
  }

  #renderEmpty(phase: LiveState["phase"]): void {
    if (this.#unserved) {
      paint(this.root, [
        h("h3", "wr-title", "Review rounds"),
        h("p", "muted", "Jig does not report per-round review history yet."),
      ]);
      return;
    }
    // Only the first read holds the room: a later one keeps what is shown.
    // The row's count may lag behind the rounds, so the first read holds
    // their room even where the row named none; an empty answer releases it.
    // The room is held before the read starts too, while the page is not yet
    // live: the approval history may already stand below from an earlier read,
    // and the read begins when the feed goes live, so holding from the start
    // keeps that history from moving down then or when the rounds answer.
    const first = this.#readFrom === 0;
    if (!this.#problem && first) {
      const waiting =
        phase === "live"
          ? "Loading review rounds…"
          : "Not live. Waiting for review rounds.";
      paint(this.root, [
        h(
          "div",
          "wr-slot",
          roundsSizer("wr-hold wr-sizer"),
          h(
            "div",
            "wr-live",
            h(
              "div",
              "wr-head",
              h("h3", "wr-title", "Review rounds"),
              h("span", "muted", waiting),
            ),
          ),
        ),
      ]);
      return;
    }
    const text =
      phase === "live"
        ? (this.#problem ??
          (this.#inflight
            ? "Loading review rounds…"
            : "No review rounds recorded yet."))
        : "Not live. Waiting for review rounds.";
    paint(this.root, [
      h("h3", "wr-title", "Review rounds"),
      h("p", this.#problem ? "checking-text" : "muted", text),
    ]);
  }

  #render({ phase }: LiveState): void {
    const payload = this.#payload;
    if (!payload || payload.rounds.length === 0) {
      this.#renderEmpty(phase);
      return;
    }
    const { rounds } = payload;
    const n = rounds.length;
    const at = Math.min(n - 1, Math.max(0, this.#selectedIndex ?? n - 1));
    const current = rounds[at];
    if (!current) return;

    const prevBtn = h("button", "wr-step-btn", icon("back", 17));
    prevBtn.type = "button";
    prevBtn.dataset.focus = "wr-prev";
    prevBtn.setAttribute("aria-label", "Previous round");
    prevBtn.disabled = at === 0;
    prevBtn.addEventListener("click", () => this.#step(at - 1, "prev"));

    const nextBtn = h("button", "wr-step-btn", icon("open", 17));
    nextBtn.type = "button";
    nextBtn.dataset.focus = "wr-next";
    nextBtn.setAttribute("aria-label", "Next round");
    nextBtn.disabled = at === n - 1;
    nextBtn.addEventListener("click", () => this.#step(at + 1, "next"));

    const hasKind = (kind: RoundMeasuredCount["kind"]) =>
      rounds.some(
        (r) =>
          r.newComments.kind === kind ||
          r.openThreads.kind === kind ||
          r.failures.kind === kind ||
          r.conflicts.kind === kind,
      );
    const notes = [
      payload.truncated ? truncatedNote(n, payload.totalRounds) : undefined,
      payload.keptFromMs === null ? undefined : keptNote(payload.keptFromMs),
      hasKind("withheld") ? WITHHELD_NOTE : undefined,
      hasKind("withdrawn") ? WITHDRAWN_NOTE : undefined,
      rounds.some(({ readLater }) => readLater) ? READ_LATER_NOTE : undefined,
    ].filter((line): line is string => line !== undefined);
    const note = notes.length > 0 ? notes.join(" ") : undefined;

    this.#reading.replaceChildren(...readingNodes(current));

    paint(this.root, [
      h(
        "div",
        "wr-slot",
        roundsSizer("wr-sizer"),
        h(
          "div",
          "wr-live",
          h(
            "div",
            "wr-head",
            h(
              "h3",
              "wr-title",
              `${n} ${payload.keptFromMs === null ? "" : "kept "}${n === 1 ? "round" : "rounds"}`,
            ),
            h("span", "muted", commentSummary(rounds)),
          ),
          ...(this.#problem && phase === "live"
            ? [h("p", "checking-text", this.#problem)]
            : []),
          ...(note ? [h("p", "muted wr-note", note)] : []),
          roundKey(rounds),
          h(
            "div",
            "wr-plot-wrap",
            buildPlot(rounds, at, (i) => this.#step(i)),
          ),
          h("p", "wr-caption", CAPTION),
          h(
            "div",
            "wr-step",
            prevBtn,
            h(
              "strong",
              "",
              `Round ${current.round} of ${n} · `,
              h("code", "", current.headSha.slice(0, 7)),
            ),
            nextBtn,
          ),
          this.#reading,
        ),
      ),
    ]);
  }
}
