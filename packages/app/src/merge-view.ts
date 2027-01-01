// Scope: the left side of Merge, on its page and as a tab of the Inbox: the suggested order, what else is open, and
// why the order starts where it does. The right side is merge-detail.ts.
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { button, h, link, sourceLink, words } from "./dom.ts";
import { icon } from "./icons.ts";
import type { Elsewhere } from "./inbox-pulls.ts";
import { kindOf, labelOf } from "./inbox-words.ts";
import { type MergeStatus, unansweredMerge } from "./merge-evidence.ts";
import { type Candidate, compare } from "./merge-order.ts";
import {
  priorityName,
  readyReason,
  recordIdentity,
  recordLinks,
  recordTitle,
} from "./record-presentation.ts";
import type { RepoIcons } from "./repo.ts";
import { inboxHref, relayHref } from "./routes.ts";
import { wallNow } from "./wall-time.ts";
import { clock } from "./work-time.ts";

type Tone = "ready" | "pending" | "stopped";

const heldBy = ["hold", "stopped"] as const;

/** What else is in the way, beside what the state already names. */
function otherBlockers({ blockerKinds = [] }: ViewerRowUpdate): string {
  return blockerKinds
    .filter((kind) => !heldBy.some((held) => held === kind))
    .map((kind) => words(kind))
    .join(" · ");
}

/** Where a pull request stands, in the words of
 * design/merge-from-dashboard-words.md. */
function mergeState(
  row: ViewerRowUpdate,
  status: MergeStatus,
): { label: string; tone: Tone; blockers: string } {
  if (unansweredMerge(row))
    return { label: "No answer from the forge", tone: "pending", blockers: "" };
  if (status === "ready")
    return { label: "Ready", tone: "ready", blockers: "" };
  const blockers = otherBlockers(row);
  if (status === "checking")
    return { label: "Checking again", tone: "pending", blockers };
  return heldBy.some((kind) => row.blockerKinds?.includes(kind))
    ? { label: "On hold", tone: "stopped", blockers }
    : { label: "Waiting", tone: "pending", blockers };
}

/** What the Inbox calls it, where the state alone does not say what waits for
 * the person. */
function askedOf(item: ViewerInboxItem | undefined): string | undefined {
  return item && kindOf(item) !== "merge-ready" ? labelOf(item) : undefined;
}

function stateCell(
  { row, status }: Candidate,
  now: number,
  item?: ViewerInboxItem,
): HTMLElement {
  const { label: state, tone, blockers } = mergeState(row, status);
  const label = askedOf(item) ?? state;
  const cell = h("span", "merge-state", label);
  cell.dataset.tone = tone;
  if ((row.autoMergeUntilMs ?? 0) > now) {
    cell.replaceChildren("Auto-merge on", h("small", "", label));
  }
  if (blockers) cell.append(h("small", "", blockers));
  if (status === "ready" && row.readySinceMs !== undefined)
    cell.append(h("small", "", "for ", clock(row.readySinceMs, now)));
  return cell;
}

/** Beside the others' by its bar. High-risk lines join it once the Hub reports
 * which areas a change has; until then nothing stands in their place. */
function linesCell({ lines }: Candidate, most: number): HTMLElement {
  if (lines === undefined) return h("div", "merge-lines");
  const fill = h("i");
  fill.style.width = `${most ? Math.round((lines / most) * 100) : 0}%`;
  const bar = h("span", "merge-bar", fill);
  bar.setAttribute("aria-hidden", "true");
  return h(
    "div",
    "merge-lines",
    `${lines} ${lines === 1 ? "line" : "lines"}`,
    bar,
  );
}

function change(
  { row, priority, status }: Candidate,
  selected: boolean,
  { repoIcons: icons, tab }: MergeListState,
): HTMLElement {
  const { workId } = row;
  const title = recordTitle(
    row,
    tab ? inboxHref("merges", workId) : relayHref("merge", workId),
  );
  const open = h("span", "open-merge", "View details", icon("open", 14));
  open.setAttribute("aria-hidden", "true");
  if (selected) title.setAttribute("aria-current", "true");
  const identity = recordIdentity(row, icons);
  const label = priorityName(priority)?.[1];
  if (label)
    identity.append(
      h(
        "span",
        `record-priority ${label.toLowerCase()}`,
        label,
        h("span", "sr-only", " priority"),
      ),
    );
  if (row.openedOutside)
    identity.append(h("span", "merge-outside", "Outside Jig"));
  const note = status === "ready" ? readyReason(row) : [];
  return h("div", "record-name", title, open, identity, ...note);
}

const className = (base: string, selected: boolean) =>
  `work-row ${base}${selected ? " selected" : ""}`;

function suggestedRow(
  candidate: Candidate,
  index: number | undefined,
  selected: boolean,
  most: number,
  now: number,
  state: MergeListState,
): HTMLLIElement {
  return h(
    "li",
    className("merge-columns", selected),
    h("span", "merge-rank", index === undefined ? "" : index + 1),
    change(candidate, selected, state),
    stateCell(candidate, now, state.tab?.waiting.get(candidate.row.workId)),
    linesCell(candidate, most),
    icon("open", 16),
  );
}

function sectionHead(
  title: string,
  ...note: readonly (string | HTMLElement)[]
): HTMLElement {
  return h("div", "merge-section", h("h2", "", title), h("span", "", ...note));
}

function list(name: string, rows: HTMLLIElement[]): HTMLElement {
  const node = h("ul", "work-rows work-table merge-table", ...rows);
  node.setAttribute("aria-label", name);
  return node;
}

export interface MergeListState {
  readonly suggested: readonly Candidate[];
  readonly tracking: readonly Candidate[];
  readonly selected: string | undefined;
  /** Off where a person chose an order of their own. */
  readonly ranked: boolean;
  /** Whether the order covers more than this page shows. */
  readonly paged: boolean;
  readonly repoIcons?: RepoIcons | undefined;
  /** Set where the list is a tab of the Inbox. */
  readonly tab?:
    | {
        readonly current: boolean;
        /** What waits for the person, by its work. */
        readonly waiting: ReadonlyMap<string, ViewerInboxItem>;
        readonly elsewhere: Elsewhere;
        readonly arrivals: readonly Candidate[];
      }
    | undefined;
}

/** Both established groups and new arrivals are part of the list. */
export function mergeRows({
  suggested,
  tracking,
  tab,
}: Pick<MergeListState, "suggested" | "tracking" | "tab">) {
  return [...suggested, ...tracking, ...(tab?.arrivals ?? [])];
}

const pulls = (count: number) =>
  `${count} open pull request${count === 1 ? "" : "s"}`;

/** What the tab leaves to Work, and the way there. */
export function elsewhereLine({ tab }: MergeListState): HTMLElement[] {
  if (!tab) return [];
  const { notReady, forOthers, automatic, ofTeams, unknownLogin } =
    tab.elsewhere;
  const said = [
    notReady && `${pulls(notReady)} not ready to merge.`,
    forOthers && `${pulls(forOthers)} ready for somebody who may merge.`,
    automatic && `${pulls(automatic)} with auto-merge on.`,
    ofTeams && "Reviews asked of a team are not listed here.",
    tab.current &&
      unknownLogin &&
      "Jig cannot tell which login is yours for some repositories. To look for review requests there, open Work and choose Everyone.",
  ].filter(Boolean);
  if (!said.length) return [];
  const work = link("See them in Work", "#work?work=pulls");
  work.dataset.focus = "merges-in-work";
  return [h("p", "muted merge-elsewhere", `${said.join(" ")} `, work)];
}

/** The same waiting items are also reachable from All if a page omits them. */
export function waitingElsewhere({
  tab,
  paged,
}: MergeListState): HTMLElement[] {
  if (!tab?.waiting.size) return [];
  const all = link(
    paged ? "see pull requests in All" : "See pull requests in All",
    inboxHref(),
  );
  all.dataset.focus = "merges-in-all";
  return [
    h(
      "p",
      "muted merge-elsewhere",
      paged
        ? "Look on another page or "
        : "Your Inbox has pull requests that wait for you. ",
      all,
      ".",
    ),
  ];
}

/** What stands beside the order: how it goes, and the longest wait in it. */
function orderNote(
  { suggested, ranked, paged }: MergeListState,
  now: number,
): (string | HTMLElement)[] {
  const waits = suggested.flatMap(({ row, status }) =>
    status === "ready" && row.readySinceMs !== undefined
      ? [row.readySinceMs]
      : [],
  );
  return [
    ranked ? `Heavier work first${paged ? " on this page" : ""}` : "",
    ...(waits.length
      ? [
          ranked ? " · longest ready for " : "Longest ready for ",
          clock(Math.min(...waits), now),
        ]
      : []),
  ];
}

/** The first that can merge now. One that stopped being ready keeps its place,
 * and is no place to start. */
const firstReady = (suggested: readonly Candidate[]) =>
  suggested.find(({ status }) => status === "ready");

/** What the details call the selected pull request. */
export function pickLabel({
  suggested,
  selected,
  ranked,
  paged,
}: MergeListState): string {
  const pick = suggested.find(({ row }) => row.workId === selected);
  if (pick?.status !== "ready") return "Pull request";
  if (pick !== firstReady(suggested)) return "Alternative pick";
  if (!ranked) return "Your first pick";
  return paged ? "First on this page" : "Recommended first";
}

function pageOf({ row }: Candidate): HTMLElement {
  const [page] = recordLinks(row);
  return sourceLink(page?.text ?? row.workId, page?.url);
}

function reason({
  suggested,
  selected,
  paged,
}: MergeListState): HTMLElement | undefined {
  const ready = suggested.filter(({ status }) => status === "ready");
  const first = ready[0];
  const pick = ready.find(({ row }) => row.workId === selected);
  if (!first || !pick) return undefined;
  const other = pick === first ? ready[1] : pick;
  const said = h(
    "p",
    "",
    pageOf(first),
    ` ranks first ${paged ? "on this page " : ""}`,
  );
  const by = other && compare(first, other).by;
  const ranks = [first, other].map(
    (entry) => priorityName(entry?.priority)?.[1],
  );
  if (other && by === "priority" && ranks.every(Boolean)) {
    const [before, after] = ranks.map((rank) => rank?.toLowerCase());
    said.append(
      `on issue priority (${before} before ${after} for `,
      pageOf(other),
      ").",
    );
  } else if (other?.lines !== undefined && by === "size") {
    said.append(
      `on change size (${first.lines} lines before ${other.lines} for `,
      pageOf(other),
      ").",
    );
  } else said.append(paged ? "now." : "in this view.");
  const how = h(
    "details",
    "",
    h("summary", "", "How the order works"),
    h(
      "p",
      "",
      "Compare issue priority first, then total additions and deletions. Unknown values sort last in each comparison. Jig does not report waiting pickups or high-risk lines yet, so they do not count. Neither does how long a pull request has been ready.",
    ),
    paged &&
      h(
        "p",
        "",
        "Jig sends this list in pages, and the order covers one page at a time. Look at the next page before you settle on the first.",
      ),
    h(
      "p",
      "",
      "The order never grants approval. Scheduling rules still decide what runs.",
    ),
  );
  how.querySelector("summary")?.setAttribute("data-focus", "merge-order");
  return h(
    "section",
    "merge-reason",
    h(
      "h3",
      "",
      icon("order", 19),
      pick === first ? "Why start here?" : "Compare your pick",
    ),
    said,
    how,
  );
}

function arrivalSection(
  state: MergeListState,
  now: number,
  applyOrder: (() => void) | undefined,
): HTMLElement[] {
  const { ranked, selected, tab } = state;
  if (!tab?.arrivals.length || !applyOrder) return [];
  const title = "New on this page";
  const apply = button(
    ranked ? "Apply suggested order" : "Apply chosen order",
    "button quiet",
  );
  apply.dataset.focus = "merge-apply-order";
  apply.addEventListener("click", applyOrder);
  return [
    sectionHead(title, apply),
    list(
      title,
      tab.arrivals.map((entry) =>
        suggestedRow(
          entry,
          undefined,
          entry.row.workId === selected,
          0,
          now,
          state,
        ),
      ),
    ),
  ];
}

export function mergeList(
  state: MergeListState,
  now = wallNow(),
  applyOrder?: () => void,
): HTMLElement[] {
  const { suggested, tracking, selected, ranked, tab } = state;
  const parts: HTMLElement[] = [];
  if (suggested.length) {
    const title = ranked ? "Suggested order" : "Your order";
    const most = Math.max(...suggested.map(({ lines }) => lines ?? 0));
    const head = h(
      "div",
      "merge-columns table-head eyebrow",
      ...["Pick", "Change", "Merge", "Changed lines"].map((name) =>
        h("span", "", name),
      ),
    );
    head.setAttribute("aria-hidden", "true");
    parts.push(
      sectionHead(title, ...orderNote(state, now)),
      head,
      list(
        title,
        suggested.map((entry, index) =>
          suggestedRow(
            entry,
            index,
            entry.row.workId === selected,
            most,
            now,
            state,
          ),
        ),
      ),
    );
  }
  if (tracking.length) {
    const others = suggested.length ? "Also tracking" : "Tracking";
    const title = tab ? "Waits for you" : others;
    parts.push(
      sectionHead(
        title,
        `${tracking.length} ${tracking.length === 1 ? "pull request" : "pull requests"}`,
      ),
      list(
        title,
        tracking.map((entry) => {
          const active = entry.row.workId === selected;
          return h(
            "li",
            className("merge-tracking", active),
            change(entry, active, state),
            stateCell(entry, now, tab?.waiting.get(entry.row.workId)),
            icon("open", 16),
          );
        }),
      ),
    );
  }
  const why = ranked ? reason(state) : undefined;
  if (why) parts.push(why);
  parts.push(...elsewhereLine(state));
  parts.push(...arrivalSection(state, now, applyOrder));
  return parts;
}
