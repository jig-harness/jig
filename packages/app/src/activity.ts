// Scope: what stands above Work's list: how busy each host was for a day, and
// how far each epic is.
import type {
  HostCapacityEntry,
  PageInfo,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { button, h, link, paint, sourceLink, words } from "./dom.ts";
import type { EpicIssue } from "./epic-graph.ts";
import { EpicPicker } from "./epic-picker.ts";
import {
  busiest,
  type Epic,
  epicForSelection,
  epicsOf,
  issueLabel,
  type Step,
} from "./epic-progress.ts";
import { DayTips } from "./day-tips.ts";
import { type EndedOn, endedHref } from "./ended-filter.ts";
import {
  attemptsOf,
  breakdownFigure,
  type DayFigure,
  machineFacts,
  machineFigure,
  outcomeFigure,
  type Outcome,
  outcomes,
  slotFigure,
  staleFigure,
  sum,
  totalFigure,
} from "./day-words.ts";
import { reported } from "./health-model.ts";
import { icon } from "./icons.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { ViewerError } from "./protocol.ts";
import { recentDays, visibleHosts } from "./query.ts";
import { priorityMark } from "./record-presentation.ts";
import { type RepoIcons, repoName } from "./repo.ts";
import { relayHref } from "./routes.ts";
import { utcText } from "./wall-time.ts";

/** Pages of recently closed work one read may take before it counts as partial. */
const CLOSED_PAGES_MAX = 5;
const RETRY_MS = 30_000;
/** Rows that moved on during a read are read again soon, but not for ever. */
const MOVED_MS = 500;
const MOVED_MAX = 3;
/** What closed lately is counted from the time of the read. */
const AGAIN_MS = 3_600_000;
const DAY_MS = 24 * AGAIN_MS;
/** More children than this get one bar for each state instead of a mark each. */
const MARKS_MAX = 60;

const steps = [
  "done",
  "in-progress",
  "queued",
  "open",
  "blocked",
  "backlogged",
  "unknown",
  "cancelled",
] as const satisfies readonly Step[];

function mark(kind: string): HTMLElement {
  const node = h("i");
  node.dataset.kind = kind.toLowerCase();
  return node;
}

const keyItem = (label: string, value?: number) =>
  h(
    "span",
    "",
    mark(label.replaceAll(" ", "-")),
    `${label} `,
    value !== undefined && h("b", "", reported(value)),
  );

/** A figure that says what it is, in the popover and to a screen reader. */
function said<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  { key, text, says }: DayFigure,
  ...more: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = h(tag, `act-tip ${className}`.trim(), text, ...more);
  node.dataset.tip = key;
  node.dataset.focus = `act-${key}`;
  node.setAttribute("aria-label", says);
  if (tag === "button") node.setAttribute("type", "button");
  return node;
}

const lowerOutcome = (outcome: Outcome) =>
  outcome.toLowerCase() as EndedOn["outcome"];

function bar(parts: readonly HTMLElement[]) {
  return h("div", "act-track", ...parts);
}

function segment(
  figure: DayFigure,
  kind: string,
  share: number,
  items: string | undefined,
) {
  const part = said("button", "act-seg", { ...figure, text: "" });
  part.dataset.kind = kind;
  // Its popover links to the items, where the hub can list them.
  if (items) part.dataset.items = items;
  part.style.width = `${share}%`;
  return part;
}

/** A bar with a single value and its printed number share one control. */
function singleMeasure(figure: DayFigure, slotUse = 0) {
  const fill = h("span", "act-seg");
  fill.dataset.kind = "utilization";
  fill.style.width = `${slotUse}%`;
  return said(
    "button",
    "act-single",
    { ...figure, text: "" },
    h("span", "act-track", slotUse > 0 && fill),
    h("span", "act-count", figure.text),
  );
}

const activityTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function hostRow(
  host: HostCapacityEntry,
  peak: number,
  now: number,
  linked: boolean,
): HTMLElement {
  const metrics = host.metrics24h;
  const name = said("button", "act-name", machineFigure(host, now));
  if (!metrics) {
    const since = now - DAY_MS;
    const time = h("time", "", activityTime.format(since));
    time.dateTime = utcText(since);
    return h(
      "div",
      "act-row",
      name,
      said(
        "button",
        "act-stale",
        staleFigure(host, activityTime.format(since)),
        time,
      ),
    );
  }
  const ended = attemptsOf(metrics);
  const total = totalFigure(host, metrics);
  const parts = outcomes.flatMap((outcome, index) => {
    const count = ended[index] ?? 0;
    return count
      ? [
          segment(
            outcomeFigure(host, outcome, count),
            outcome.toLowerCase(),
            (count * 100) / peak,
            linked
              ? endedHref({
                  hostId: host.hostId,
                  outcome: lowerOutcome(outcome),
                })
              : undefined,
          ),
        ]
      : [];
  });
  const slotUse = metrics.slotUtilizationPct;
  const slots = slotFigure(host, slotUse);
  return h(
    "div",
    "act-row",
    name,
    h(
      "div",
      "act-measure",
      h("span", "", "Attempts"),
      ...(parts.length
        ? [bar(parts), said("button", "act-count", total)]
        : [singleMeasure(total)]),
      said("button", "act-breakdown", breakdownFigure(host, metrics)),
    ),
    slotUse === null
      ? said("button", "act-stale", slots)
      : h(
          "div",
          "act-measure",
          h("span", "", "Slot use"),
          singleMeasure(slots, slotUse),
        ),
  );
}

function hostDetail(host: HostCapacityEntry, now: number): HTMLElement {
  return h("li", "", `${host.displayName} · ${machineFacts(host, now)}`);
}

type StepCount = readonly [step: Step, count: number];

/** Only the steps some child is at. A tracker that names no steps would
 * otherwise read as one with nothing in them. */
const stepCounts = ({ children }: Epic): StepCount[] =>
  steps
    .map(
      (step): StepCount => [
        step,
        children.filter((child) => child.step === step).length,
      ],
    )
    .filter(([, count]) => count > 0);

function marks(counts: readonly StepCount[]): HTMLElement[] {
  const many = sum(counts.map(([, count]) => count)) > MARKS_MAX;
  return counts.flatMap(([step, count]) => {
    if (!many) return Array.from({ length: count }, () => mark(step));
    const part = mark(step);
    part.style.flexGrow = String(count);
    return [part];
  });
}

const issueName = ({ issueKey, title }: EpicIssue) =>
  [issueLabel(issueKey), title].filter(Boolean).join(" ");

function issueLink(issue: EpicIssue): HTMLAnchorElement {
  const anchor = link(issueName(issue), relayHref("work", issue.workId));
  anchor.dataset.focus = `wait-${issue.id}`;
  return anchor;
}

function waitItems({ waits, partialWaits }: Epic): HTMLElement[] {
  const items = waits.map(({ from, to }) =>
    h("li", "", issueLink(from), " must finish before ", issueLink(to), "."),
  );
  if (partialWaits)
    items.push(
      h(
        "li",
        "",
        items.length
          ? "Other dependencies are unknown."
          : "Dependencies are unknown for some of these issues.",
      ),
    );
  else if (!items.length)
    items.push(h("li", "", "None of these issues waits for another."));
  return items;
}

/** Which epic it is: where it is kept, its ID, its rank, and its own page. */
function epicFacts(
  { repoId, key, own, href }: Epic,
  icons?: RepoIcons,
): HTMLElement[] {
  const id = sourceLink(key, own?.url);
  id.dataset.focus = "epic-source";
  const open = link("Open epic →", href);
  open.dataset.focus = "epic-open";
  return [
    repoId && repoName(repoId, false, icons),
    id,
    priorityMark(own?.priority),
    open,
  ].filter((part) => !!part);
}

/** Whether an issue left the feed, which is how the feed tells that it closed. */
function issueLeft(prior: LiveState, next: LiveState): boolean {
  const rows = next.view?.rows;
  if (!rows || prior.view?.rows === rows) return false;
  for (const { workId, issueKey } of prior.view?.rows.values() ?? [])
    if (issueKey && !rows.has(workId)) return true;
  return false;
}

export class Activity {
  readonly root: HTMLElement;
  readonly #viewer: LiveViewer;
  readonly #letters: { readonly on: boolean };
  readonly #toggle = button("", "act-toggle");
  readonly #toggleText = h("span");
  readonly #panels = h("div", "act-panels");
  readonly #hosts = h("section", "act-day");
  readonly #chart = h("div", "act-chart");
  readonly #tips: DayTips;
  readonly #reports = h("ul");
  readonly #epics = h("section");
  readonly #epic: EpicPicker;
  readonly #about = h("div", "act-about");
  readonly #note = h("div", "act-note");
  readonly #marks = h("div", "act-blocks");
  readonly #steps = h("div", "act-key");
  readonly #waitsTitle = h("summary");
  readonly #waits = h("ul");
  #state: LiveState;
  #epicId: string | undefined;
  #selected: string | undefined;
  #visible = true;
  readonly #alwaysOpen: () => boolean;
  #followSelection = false;
  #closed: readonly ViewerRowUpdate[] = [];
  /** Whether `#closed` is all that closed lately, as of its last read. */
  #whole = false;
  /** Whether something may have closed that no read has told of yet. */
  #unread = false;
  #read = false;
  #due = true;
  #readAtMs = 0;
  #moved = 0;
  /** Set while a failed read waits for its next try. */
  #pausing = false;
  #known: readonly Epic[] = [];
  #epicsFrom: readonly unknown[] = [];
  #signal: AbortController | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    viewer: LiveViewer,
    letters: { readonly on: boolean },
    alwaysOpen: () => boolean = () => true,
  ) {
    this.#alwaysOpen = alwaysOpen;
    this.#viewer = viewer;
    this.#letters = letters;
    this.#epic = new EpicPicker((id) => {
      this.#followSelection = false;
      this.#epicId = id;
      this.#render();
    });
    this.#state = viewer.state;
    this.#marks.setAttribute("aria-hidden", "true");
    this.#toggle.prepend(icon("chart", 18), this.#toggleText, icon("down", 16));
    this.#hosts.append(
      h("div", "act-top", h("h2", "", "Last 24 hours")),
      this.#chart,
      h(
        "details",
        "",
        h("summary", "", "Duration and reporting age"),
        this.#reports,
      ),
    );
    this.#epics.append(
      h("div", "act-top", h("h2", "", "Epic progress"), this.#epic.root),
      this.#about,
      this.#note,
      this.#marks,
      this.#steps,
      h("details", "", this.#waitsTitle, this.#waits),
    );
    this.#chart.setAttribute("role", "group");
    this.#chart.setAttribute(
      "aria-label",
      "Attempts and slot use of each machine. Use the arrow keys to move between figures.",
    );
    this.#tips = new DayTips(this.#hosts, this.#chart);
    this.#panels.append(this.#hosts, this.#epics);
    this.root = h("section", "act", this.#toggle, this.#panels);
    this.root.setAttribute("aria-label", "Activity and epic progress");
    this.#open(false);
    this.#toggle.addEventListener("click", () =>
      this.#open(this.#panels.dataset.open !== "true"),
    );
    this.update(viewer.state);
  }

  /** A narrow page folds the panels away. A wide one always shows them. */
  #open(open: boolean): void {
    this.#panels.dataset.open = String(open);
    this.#toggle.setAttribute("aria-expanded", String(open));
    if (open) this.#refresh();
    else if (!this.#alwaysOpen()) this.#stop();
  }

  /** Opens the menu of epics. Without an epic there is none. */
  pickEpic(): boolean {
    if (this.root.hidden || this.#epics.hidden) return false;
    this.#open(true);
    this.#epic.open();
    return true;
  }

  update(state: LiveState, selected?: string, visible = true): void {
    this.#visible = visible;
    if (selected !== this.#selected) {
      this.#selected = selected;
      this.#followSelection = selected !== undefined;
    }
    // What closes while the connection is away leaves no trace in the feed.
    const closes =
      issueLeft(this.#state, state) ||
      (state.phase === "live" && this.#state.phase !== "live");
    this.#unread ||= closes;
    this.#due ||= closes || state.now - this.#readAtMs >= AGAIN_MS;
    this.#state = state;
    if (state.phase !== "live" || !this.#shown()) this.#stop();
    this.#refresh();
    this.#render();
  }

  /** The browser may wake the same page later, and then it reads again. */
  dispose(): void {
    this.#stop();
    this.#tips.close();
  }

  #stop(): void {
    this.#signal?.abort();
    this.#signal = undefined;
    clearTimeout(this.#timer);
    this.#pausing = false;
    this.#due = true;
  }

  /** A Hub without feeds has no epics to count: it lists only open work. */
  #serves(): boolean {
    const { view } = this.#state;
    return view !== undefined && view.listed === undefined;
  }

  #shown(): boolean {
    return (
      this.#visible &&
      (this.#alwaysOpen() || this.#panels.dataset.open === "true")
    );
  }

  #refresh(): void {
    if (!this.#shown()) return;
    if (!this.#due || this.#signal || this.#pausing || !this.#serves()) return;
    if (this.#state.phase !== "live") return;
    this.#due = false;
    this.#readAtMs = this.#state.now;
    clearTimeout(this.#timer);
    const controller = new AbortController();
    this.#signal = controller;
    this.#readClosed(controller.signal)
      .then(({ rows, whole }) => {
        if (controller.signal.aborted) return;
        this.#signal = undefined;
        this.#closed = rows;
        this.#whole = whole;
        // What closed during this read made the next one due.
        this.#unread &&= this.#due;
        this.#read = true;
        this.#moved = 0;
        this.#refresh();
        this.#render();
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        this.#signal = undefined;
        const moved =
          error instanceof ViewerError &&
          error.code === "superseded" &&
          this.#moved < MOVED_MAX;
        this.#moved = moved ? this.#moved + 1 : 0;
        if (!moved) {
          this.#read = true;
          this.#whole = false;
        }
        this.#pausing = true;
        this.#timer = setTimeout(
          () => {
            this.#pausing = false;
            this.#due = true;
            this.#refresh();
          },
          moved ? MOVED_MS : RETRY_MS,
        );
        this.#render();
      });
  }

  async #readClosed(signal: AbortSignal) {
    const rows: ViewerRowUpdate[] = [];
    let page: PageInfo | undefined;
    for (let read = 0; read < CLOSED_PAGES_MAX; read += 1) {
      const answer = await this.#viewer.list(
        {
          filter: {
            workflowStates: ["done", "cancelled"],
            includeRecentlyDone: true,
          },
          limit: 200,
          ...(page?.nextCursor ? { pageCursor: page.nextCursor } : {}),
        },
        signal,
      );
      signal.throwIfAborted();
      rows.push(...answer.items);
      page = answer.page;
      if (page.nextCursor === null) return { rows, whole: true };
    }
    return { rows, whole: false };
  }

  #render(): void {
    const hosts = this.#renderHosts();
    const epics = this.#renderEpics();
    this.#hosts.hidden = !hosts;
    if (!hosts) this.#tips.close();
    this.#epics.hidden = !epics;
    this.root.hidden = !hosts && !epics;
    const title = !hosts
      ? "Epic progress"
      : epics
        ? "Activity & epic progress"
        : "Activity";
    if (this.#toggleText.textContent !== title)
      this.#toggleText.textContent = title;
  }

  #renderHosts(): boolean {
    if (!this.#serves() || this.#state.authority?.fleetScope !== "all")
      return false;
    const hosts = visibleHosts(this.#state);
    if (!hosts.length) return false;
    const { now } = this.#state;
    const peak = Math.max(
      1,
      ...hosts.map((host) => {
        const metrics = host.metrics24h;
        return metrics ? sum(attemptsOf(metrics)) : 0;
      }),
    );
    const linked = !!this.#state.authority?.workFilters?.includes("endedOn");
    const rows = hosts.map((host) => hostRow(host, peak, now, linked));
    this.#tips.rove(
      rows.flatMap((row) => [
        ...row.querySelectorAll<HTMLElement>("[data-tip]"),
      ]),
    );
    paint(this.#chart, rows);
    this.#tips.refresh();
    paint(
      this.#reports,
      hosts.map((host) => hostDetail(host, now)),
    );
    return true;
  }

  /** The epics of the open work and of what closed lately. */
  #counted(): readonly Epic[] {
    const rows = this.#serves() ? this.#state.view?.rows : undefined;
    const from = [rows, this.#closed] as const;
    if (from.some((part, index) => part !== this.#epicsFrom[index])) {
      this.#epicsFrom = from;
      const known = new Map(this.#closed.map((row) => [row.workId, row]));
      // The feed knows better than a list read before it.
      for (const row of rows?.values() ?? []) known.set(row.workId, row);
      this.#known = rows ? epicsOf(known.values()) : [];
    }
    return this.#known;
  }

  /** How much of what closed lately the count holds. */
  #coverage(): string {
    if (!this.#read || (this.#whole && this.#unread))
      return "Loading recently closed work…";
    return this.#whole
      ? `Closed in last ${recentDays} days included`
      : "Some recently closed work is missing";
  }

  #followEpicSelection(epics: readonly Epic[]): void {
    if (!this.#followSelection || !this.#selected) return;
    const row = this.#state.view?.rows.get(this.#selected);
    const parent = epicForSelection(this.#selected, row, epics);
    if (!parent) return;
    this.#epicId = parent.id;
    this.#followSelection = false;
  }

  #renderEpics(): boolean {
    const epics = this.#counted();
    this.#followEpicSelection(epics);
    const epic = epics.find(({ id }) => id === this.#epicId) ?? busiest(epics);
    if (!epic) return false;
    this.#epicId = epic.id;
    const icons = this.#state.view?.repoIcons;
    const counted = this.#whole && !this.#unread;
    this.#epic.update(epics, epic.id, counted, this.#letters.on, icons);
    paint(this.#about, epicFacts(epic, icons));
    const total = epic.children.length;
    const noun = total === 1 ? "child" : "children";
    paint(this.#note, [
      h("strong", "", reported(total)),
      this.#read && !this.#whole
        ? h("b", "", `${noun} loaded · partial`)
        : h("span", "", `visible ${noun}`),
      h("span", "act-coverage", this.#coverage()),
    ]);
    const counts = stepCounts(epic);
    paint(this.#marks, marks(counts));
    paint(
      this.#steps,
      counts.map(([step, count]) => keyItem(words(step), count)),
    );
    const title = `Dependencies${epic.partialWaits ? " · partial" : ""}`;
    if (this.#waitsTitle.textContent !== title)
      this.#waitsTitle.textContent = title;
    paint(this.#waits, waitItems(epic));
    return true;
  }
}
