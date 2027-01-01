// Scope: one line of the Work table: what an item is, where it stands and how
// big its change is. Everything else it has to say is in its details.
import type { AccountBudget, ViewerRowUpdate } from "@jig/protocol/contract";
import { button, h, replaceWithFocus, words } from "./dom.ts";
import { age } from "./health-model.ts";
import {
  priorityMark,
  readyReason,
  recordIdentity,
  recordTitle,
  statusBadges,
} from "./record-presentation.ts";
import { accountName, accountProviders } from "./provider-mark.ts";
import type { RepoIcons } from "./repo.ts";
import { roundsCell } from "./round-spark.ts";
import { relayHref } from "./routes.ts";
import { type EndedOn, endedHref } from "./ended-filter.ts";
import { outsideWorkHref } from "./work-groups.ts";
import { clock, elapsed, readableTime, waitingTime } from "./work-time.ts";

function diffCell(row: ViewerRowUpdate): HTMLElement {
  const { additions, deletions, changedFiles } = row;
  if (additions === undefined && deletions === undefined)
    return h("span", "record-diff none", "—");
  return h(
    "span",
    "record-diff",
    h("span", "sr-only", "Lines changed "),
    h(
      "code",
      "",
      h("span", "good", `+${additions ?? "?"}`),
      " ",
      h("span", "bad", `−${deletions ?? "?"}`),
    ),
    changedFiles !== undefined &&
      h(
        "small",
        "",
        `${changedFiles} ${changedFiles === 1 ? "file" : "files"}`,
      ),
  );
}

/** An earlier Hub sends no rounds, and its figures are of all comments. */
export function tableHead(hasRounds: boolean): HTMLElement {
  const columns = [
    "Priority",
    "Change",
    "State",
    "Diff",
    hasRounds ? "Rounds · New" : "Comments",
    "Elapsed",
  ];
  const head = h(
    "div",
    "record-columns table-head eyebrow",
    ...columns.map((name) => h("span", "", name)),
  );
  // Each line says the same in words, and a list has no header to point at.
  head.setAttribute("aria-hidden", "true");
  return head;
}

/** What else the Hub reports of it, in a line of its own below the columns. */
function report(
  {
    agentModel,
    agentAccount,
    repairRounds,
    lastContactAtMs,
    ciStatus,
    updatedAtMs,
  }: ViewerRowUpdate,
  host: string | undefined,
  now: number,
  accounts?: readonly AccountBudget[],
  ci = "Checks",
): HTMLElement {
  const fact = (name: string, value: string | HTMLElement, style = "") =>
    h("span", "", `${name} `, h("b", style, value));
  return h(
    "div",
    "record-report",
    host !== undefined && fact("Machine", host),
    agentModel && fact("Model", agentModel),
    agentAccount &&
      fact(
        "Account",
        accountName(agentAccount, accountProviders(accounts).get(agentAccount)),
      ),
    repairRounds !== undefined && fact("Repair rounds", String(repairRounds)),
    lastContactAtMs !== undefined &&
      fact("Last contact", clock(lastContactAtMs, now)),
    ciStatus &&
      ciStatus !== "unknown" &&
      fact(ci, words(ciStatus), ciStatus === "failed" ? "bad" : ""),
    fact("Last update", readableTime(age(updatedAtMs, now))),
  );
}

export interface RowContext {
  readonly outside?: boolean;
  /** The figure of Last 24 hours the list shows, kept by each item's link. */
  readonly ended?: EndedOn | undefined;
  readonly now: number;
  readonly listed: boolean;
  readonly hosts: ReadonlyMap<string, string>;
  readonly selected: string | undefined;
  readonly repoIcons?: RepoIcons | undefined;
  /** Health's accounts, which say the provider of a row's account. */
  readonly accounts?: readonly AccountBudget[] | undefined;
}

export function tableRow(
  row: ViewerRowUpdate,
  {
    now,
    listed,
    hosts,
    selected,
    repoIcons,
    accounts,
    outside,
    ended,
  }: RowContext,
): HTMLLIElement {
  const active = selected === row.workId;
  const title = recordTitle(
    row,
    ended
      ? endedHref(ended, row.workId)
      : outside
        ? outsideWorkHref(row.workId)
        : relayHref("work", row.workId),
  );
  if (active) title.setAttribute("aria-current", "true");
  const state = statusBadges(row, now, listed);
  if ((row.autoMergeUntilMs ?? 0) > now)
    state.prepend(h("span", "tag", "Auto-merge on"));
  if (row.isDraft) state.append(h("span", "tag", "Draft"));
  const waiting = waitingTime(row, now);
  if (waiting)
    state.append(
      h(
        "small",
        "record-time",
        h("span", "sr-only", "Approval wait "),
        waiting,
      ),
    );
  state.classList.add("record-state");
  const time = elapsed(row, now);
  const note = readyReason(row, listed ? Infinity : now);
  return h(
    "li",
    `work-row record-columns${active ? " selected" : ""}`,
    priorityMark(row.priority) ?? h("span", "record-priority none"),
    h("div", "record-name", title, recordIdentity(row, repoIcons), ...note),
    state,
    diffCell(row),
    roundsCell(row),
    h(
      "span",
      "record-elapsed",
      h("span", "column-word", "Elapsed "),
      time ?? readableTime("—"),
    ),
    report(
      row,
      (row.hostId && hosts.get(row.hostId)) || undefined,
      now,
      accounts,
      note.length ? "Required checks" : "Checks",
    ),
  );
}

/** A changed line can wrap differently on a phone. Keep a surviving visible
 * line at the same place in the viewport when the table is painted again. */
export function paintWorkTable(
  panel: HTMLElement,
  table: HTMLUListElement,
  preceding: HTMLElement[],
  steady = false,
): void {
  const children = [...preceding, table];
  if (
    panel.childNodes.length === children.length &&
    children.every((node, at) => node.isEqualNode(panel.childNodes.item(at)))
  ) {
    return;
  }
  const scroller = document.scrollingElement;
  const anchor =
    scroller?.scrollTop || steady ? workAnchor(panel, table) : undefined;
  replaceWithFocus(panel, ...children);
  if (anchor && scroller) {
    scroller.scrollTop += anchor.next.getBoundingClientRect().top - anchor.top;
  }
}

function workAnchor(panel: HTMLElement, table: HTMLUListElement) {
  const rows = new Map(
    [...table.querySelectorAll<HTMLElement>("[data-work-id]")].map((row) => [
      row.dataset.workId,
      row,
    ]),
  );
  for (const row of panel.querySelectorAll<HTMLElement>("[data-work-id]")) {
    const next = rows.get(row.dataset.workId);
    if (!next) continue;
    const { top, bottom } = row.getBoundingClientRect();
    if (bottom > 0 && top < (document.defaultView?.innerHeight ?? 0))
      return { next, top };
  }
  return undefined;
}

/** Says that the rows left the chosen order, with the press that restores it. */
export function orderNotice(mayPress: boolean, onPress: () => void) {
  const sort = button("Sort rows");
  sort.dataset.focus = "restore-work-order";
  sort.disabled = !mayPress;
  sort.addEventListener("click", onPress);
  return h("p", "work-order-note", "Rows are out of the chosen order.", sort);
}

/** Something open over or beside the list that a re-sort would move under. */
const OPEN_LAYER =
  'dialog[open], .filter-toggle[aria-expanded="true"], [role="combobox"][aria-expanded="true"]';

/** Whether a person is at the top of the page, with nothing open or in use. */
export const isUntouched = (list: HTMLElement): boolean =>
  !document.querySelector(OPEN_LAYER) &&
  document.visibilityState === "visible" &&
  list.getBoundingClientRect().top >= 0 &&
  !list.contains(document.activeElement);

/** The lines of the table, each found again by its work. */
export function tableOf(
  rows: readonly { readonly row: ViewerRowUpdate }[],
  context: Parameters<typeof tableRow>[1],
): HTMLUListElement {
  const table = h(
    "ul",
    "work-rows work-table",
    ...rows.map(({ row }) => {
      const line = tableRow(row, context);
      line.dataset.workId = row.workId;
      return line;
    }),
  );
  table.setAttribute("aria-label", "Work");
  return table;
}
