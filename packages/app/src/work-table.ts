// Scope: one line of the Work table: what an item is, where it stands and how
// big its change is. Everything else it has to say is in its details.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { h, sourceLink } from "./dom.ts";
import { age } from "./health-model.ts";
import {
  recordLinks,
  recordTitle,
  statusBadges,
} from "./record-presentation.ts";
import { relayHref } from "./routes.ts";

/** Ranks as the Hub sends them, from 1. No rank is known to be none when the
 * tracker says so, and unknown when it says nothing. */
const ranks = [
  ["⇈", "Urgent"],
  ["▴", "High"],
  ["◆", "Medium"],
  ["▾", "Low"],
] as const;

function priorityCell({ priority }: ViewerRowUpdate): HTMLElement {
  const [glyph, label] =
    priority === undefined
      ? ["?", "Unknown"]
      : (ranks[(priority ?? 0) - 1] ?? ["○", "Unset"]);
  const sign = h("span", "", glyph);
  sign.setAttribute("aria-hidden", "true");
  const cell = h(
    "span",
    `record-priority ${label.toLowerCase()}`,
    sign,
    " ",
    label,
    h("span", "sr-only", " priority"),
  );
  return cell;
}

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
  "Updated",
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

export interface RowContext {
  readonly now: number;
  readonly listed: boolean;
  readonly hosts: ReadonlyMap<string, string>;
  readonly selected: string | undefined;
}

export function tableRow(
  row: ViewerRowUpdate,
  { now, listed, hosts, selected }: RowContext,
): HTMLLIElement {
  const active = selected === row.workId;
  const title = recordTitle(row, relayHref("work", row.workId));
  if (active) title.setAttribute("aria-current", "true");
  const state = statusBadges(row, now, listed);
  if (row.isDraft) state.append(h("span", "tag", "Draft"));
  state.classList.add("record-state");
  const updated = h(
    "span",
    "record-updated",
    h("span", "updated-word", "Updated "),
    `${age(row.updatedAtMs, now)} ago`,
  );
  const host = row.hostId && hosts.get(row.hostId);
  if (host) updated.append(h("small", "", host));
  return h(
    "li",
    `work-row record-columns${active ? " selected" : ""}`,
    priorityCell(row),
    h(
      "div",
      "record-name",
      title,
      h(
        "div",
        "record-identity",
        h("span", "", `${row.repoId} ·`),
        ...recordLinks(row).map(({ text, url }) => {
          const page = sourceLink(text, url);
          // The age repaints this line, which must not take focus from a link.
          page.dataset.focus = `${row.workId} ${text}`;
          return page;
        }),
      ),
    ),
    state,
    diffCell(row),
    commentsCell(row),
    updated,
  );
}
