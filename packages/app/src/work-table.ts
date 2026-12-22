// Scope: one line of the Work table: what an item is, where it stands and how
// big its change is. Everything else it has to say is in its details.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { h, words } from "./dom.ts";
import { age } from "./health-model.ts";
import {
  priorityMark,
  recordIdentity,
  recordTitle,
  statusBadges,
} from "./record-presentation.ts";
import type { RepoIcons } from "./repo.ts";
import { relayHref } from "./routes.ts";
import { elapsed, readableTime, waitingTime } from "./work-time.ts";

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

function commentsCell(row: ViewerRowUpdate): HTMLElement {
  const { commentCount, unresolvedThreadCount: open } = row;
  if (commentCount === undefined && open === undefined)
    return h("span", "record-comments none", "—");
  return h(
    "span",
    "record-comments",
    commentCount !== undefined &&
      `${commentCount} ${commentCount === 1 ? "comment" : "comments"}`,
    h("small", open ? "waiting" : "", `${open ?? "?"} open`),
  );
}

const columns = [
  "Priority",
  "Change",
  "State",
  "Diff",
  "Comments",
  "Elapsed",
] as const;

export function tableHead(): HTMLElement {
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
  { ciStatus, updatedAtMs }: ViewerRowUpdate,
  host: string | undefined,
  now: number,
): HTMLElement {
  const fact = (name: string, value: string | HTMLElement, style = "") =>
    h("span", "", `${name} `, h("b", style, value));
  return h(
    "div",
    "record-report",
    host !== undefined && fact("Host", host),
    ciStatus &&
      ciStatus !== "unknown" &&
      fact("Checks", words(ciStatus), ciStatus === "failed" ? "bad" : ""),
    fact("Last update", readableTime(age(updatedAtMs, now))),
  );
}

export interface RowContext {
  readonly now: number;
  readonly listed: boolean;
  readonly hosts: ReadonlyMap<string, string>;
  readonly selected: string | undefined;
  readonly repoIcons?: RepoIcons | undefined;
}

export function tableRow(
  row: ViewerRowUpdate,
  { now, listed, hosts, selected, repoIcons }: RowContext,
): HTMLLIElement {
  const active = selected === row.workId;
  const title = recordTitle(row, relayHref("work", row.workId));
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
  return h(
    "li",
    `work-row record-columns${active ? " selected" : ""}`,
    priorityMark(row.priority) ?? h("span", "record-priority none"),
    h("div", "record-name", title, recordIdentity(row, repoIcons)),
    state,
    diffCell(row),
    commentsCell(row),
    h(
      "span",
      "record-elapsed",
      h("span", "column-word", "Elapsed "),
      time ?? readableTime("—"),
    ),
    report(row, (row.hostId && hosts.get(row.hostId)) || undefined, now),
  );
}
