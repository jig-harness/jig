// Scope: the declared priorities on Health: which records order the issues, each
// objective with its share, and what it started since Monday. A Hub that does
// not serve them, or not to this viewer, leaves the page without the section.
import type {
  PrioritiesObjective,
  PrioritiesStatus,
} from "@jig/protocol/priorities-status";
import { h, link, paint } from "./dom.ts";
import { reported } from "./health-model.ts";
import { type Fact, facts } from "./host-card.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic, ViewerError } from "./protocol.ts";
import { recordId } from "./record-presentation.ts";
import { relayHref } from "./routes.ts";

const readMs = 30_000;
const unservedMs = 20 * readMs;

type Rows = NonNullable<LiveState["view"]>["rows"];

const lanes: Record<PrioritiesObjective["lane"], string> = {
  core: "Core",
  tactical: "Tactical",
  peripheral: "Peripheral",
  "bug-other": "Other bugs",
};

const day = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

/** The started issues that the feed lists. The count beside them has all. */
function workLinks(work: readonly string[], rows: Rows): HTMLElement | false {
  const known = work.flatMap((workId) => rows.get(workId) ?? []);
  if (!known.length) return false;
  return h(
    "p",
    "priority-work",
    ...known.map((row) => {
      const anchor = link(recordId(row), relayHref("work", row.workId));
      anchor.dataset.focus = `priority-${row.workId}`;
      if (row.title) anchor.title = row.title;
      return anchor;
    }),
  );
}

function objectiveRow(objective: PrioritiesObjective, rows: Rows): HTMLElement {
  const { lane, name, sharePercent, started, work } = objective;
  return h(
    "li",
    "",
    h(
      "div",
      "priority-objective",
      h(
        "span",
        "",
        h("b", "", name),
        h(
          "small",
          "muted",
          `${lanes[lane]} · ${sharePercent}% of the lane over all repositories`,
        ),
      ),
      h("span", "", `${reported(started)} started or offered`),
    ),
    workLinks(work, rows),
  );
}

function recordBlock(
  record: PrioritiesStatus["records"][number],
  rows: Rows,
): HTMLElement {
  const { level, objectives, repositories, revision, scope } = record;
  const title =
    level === "individual" ? "Individual record" : `Record of ${scope}`;
  return h(
    "section",
    "priority-record",
    h("h3", "", `${title}, revision ${revision}`),
    level === "individual" &&
      h("p", "muted", `Orders ${repositories.join(", ")}`),
    h(
      "ul",
      "priority-objectives",
      ...objectives.map((objective) => objectiveRow(objective, rows)),
    ),
  );
}

function card(
  status: PrioritiesStatus,
  rows: Rows,
  problem: string | undefined,
): HTMLElement {
  const { individualRevision, records } = status;
  const unused =
    individualRevision !== null &&
    !records.some(({ level }) => level === "individual");
  const counted: Fact[] = [
    ...status.lanes.map(
      ({ lane, sharePercent, started }): Fact => [
        `${lanes[lane]}, ${sharePercent}% of the starts in lanes`,
        `${reported(started)} started or offered`,
      ],
    ),
    [
      "Urgent, before all lanes",
      `${reported(status.urgent)} started or offered`,
    ],
    [
      "High bugs, before the lanes",
      `${reported(status.highBugs)} started or offered`,
    ],
    [
      "In no objective, last",
      `${reported(status.unallocated)} started or offered`,
    ],
  ];
  return h(
    "section",
    "health-card priorities",
    h(
      "div",
      "health-heading",
      h("h2", "", "Priorities"),
      h("span", "eyebrow", `Since ${day.format(status.weekStartMs)} UTC`),
    ),
    problem !== undefined && h("p", "checking-text", problem),
    !records.length &&
      h(
        "p",
        "muted",
        "No priorities record is in force. The tracker’s priority decides.",
      ),
    unused &&
      h(
        "p",
        "checking-text",
        `The individual record, revision ${individualRevision}, orders no repository.`,
      ),
    facts(...counted),
    ...records.map((record) => recordBlock(record, rows)),
    status.holds.length > 0 &&
      h(
        "section",
        "priority-record",
        h("h3", "", "Held: starts only on a dispatch"),
        h(
          "ul",
          "health-list",
          ...status.holds.map(({ repository, held }) =>
            h("li", "", `${repository}: ${held.join("; ")}`),
          ),
        ),
        h("p", "muted", "A dispatch of a held issue still starts it."),
      ),
    status.problems.length > 0 &&
      h(
        "section",
        "priority-record",
        h("h3", "", "Does not count now"),
        h(
          "ul",
          "health-list",
          ...status.problems.map((text) => h("li", "checking-text", text)),
        ),
      ),
  );
}

/** The card before the Hub answered once. */
const unread = (problem: string) =>
  h(
    "section",
    "health-card priorities",
    h("div", "health-heading", h("h2", "", "Priorities")),
    h("p", "checking-text", problem),
  );

export class PrioritiesSection {
  readonly root = h("div", "priorities-section");
  readonly #viewer: LiveViewer;
  #scopeEpoch: number;
  #reading: AbortController | undefined;
  #status: PrioritiesStatus | undefined;
  #problem: string | undefined;
  #readFrom = 0;

  constructor(viewer: LiveViewer) {
    this.#viewer = viewer;
    this.#scopeEpoch = viewer.state.scopeEpoch;
    this.root.hidden = true;
  }

  /** The page calls this at each change, and at least every 30 seconds. */
  update(state: LiveState, allowed: boolean): void {
    if (state.scopeEpoch !== this.#scopeEpoch) {
      this.#scopeEpoch = state.scopeEpoch;
      this.dispose();
      this.#status = undefined;
      this.#problem = undefined;
      this.#readFrom = 0;
    }
    const { now, phase } = state;
    const from = Math.max(this.#readFrom, this.#viewer.capacityFrom);
    if (allowed && phase === "live" && !this.#reading && now >= from)
      void this.#read();
    this.#render(state);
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
      const status = await this.#viewer.status(
        "priorities.status",
        reading.signal,
      );
      if (reading.signal.aborted) return;
      this.#status = status;
      this.#problem = undefined;
    } catch (error) {
      if (reading.signal.aborted) return;
      if (error instanceof ViewerError && error.code === "not-found") {
        this.#status = undefined;
        this.#problem = undefined;
        nextMs = unservedMs;
      } else if (this.#viewer.state.phase !== "live") nextMs = 0;
      else this.#problem = diagnostic(error, "Priorities unavailable.");
    }
    this.#reading = undefined;
    const { state } = this.#viewer;
    this.#readFrom = state.now + nextMs;
    this.#render(state);
  }

  /** A Hub that serves no priorities, or not to this viewer, has no card. */
  #render({ phase, view }: LiveState): void {
    const status = this.#status;
    const problem =
      phase === "live" ? this.#problem : "Not live. This is the last report.";
    this.root.hidden = !status && !this.#problem;
    paint(
      this.root,
      status
        ? [card(status, view?.rows ?? new Map(), problem)]
        : this.#problem
          ? [unread(this.#problem)]
          : [],
    );
  }
}
