// Scope: the small chart of a Work row: how many review rounds its pull request
// had, a bar for the new comments of each, and what they add up to. A round that
// is not measured is a gap, never a zero.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { h, svg } from "./dom.ts";

type Rounds = NonNullable<ViewerRowUpdate["reviewRounds"]>;
type Count = Rounds["openThreads"];

const WORDS = {
  absent: "unread",
  withheld: "withheld",
  withdrawn: "withdrawn",
} as const;

const said = (count: Count) =>
  typeof count === "number" ? String(count) : WORDS[count];

/** Fewer rounds than this keep the width of a bar, so rows compare. */
const SLOTS = 14;

function label({ count, newComments, openComments }: Rounds): string {
  const shown = newComments.length;
  const which =
    shown < count
      ? `New comments in the latest ${shown} of ${count} rounds`
      : "New comments per round";
  const byRound = newComments.map((count, index) => {
    const open = openComments?.[index];
    if (open === undefined) return said(count);
    return typeof open === "number"
      ? `${said(count)} (${open} open)`
      : `${said(count)} (open count ${said(open)})`;
  });
  return `${which}: ${byRound.join(", ")}`;
}

function appendSparkRound(
  chart: SVGSVGElement,
  x: number,
  width: number,
  count: number,
  open: Count | undefined,
  peak: number,
): void {
  const height = Math.max(1, (count * 22) / peak);
  const openHeight =
    typeof open === "number" && count > 0
      ? (height * Math.min(count, open)) / count
      : 0;
  const rect = (bottom: number, size: number, kind: string) =>
    svg("rect", {
      x,
      y: bottom - size,
      width,
      height: size,
      class: `round-bar${kind}`,
      ...(kind === " round-bar-open" && {
        "stroke-dasharray": "2 1",
        "vector-effect": "non-scaling-stroke",
      }),
    });
  if (height > openHeight) {
    const kind = !count
      ? " zero"
      : typeof open === "number"
        ? ""
        : " round-bar-unknown";
    chart.append(rect(23, height - openHeight, kind));
  }
  if (openHeight > 0)
    chart.append(
      rect(23 - (height - openHeight), openHeight, " round-bar-open"),
    );
}

function spark(rounds: Rounds): SVGSVGElement {
  const { newComments, openComments } = rounds;
  const unit = 99 / Math.max(SLOTS, newComments.length);
  const peak = Math.max(
    1,
    ...newComments.filter((count) => typeof count === "number"),
  );
  const chart = svg("svg", {
    viewBox: "0 0 100 24",
    role: "img",
    "aria-label": label(rounds),
    class: "round-spark",
  });
  for (const [index, count] of newComments.entries())
    if (typeof count === "number")
      appendSparkRound(
        chart,
        index * unit,
        unit * 0.72,
        count,
        openComments?.[index],
        peak,
      );
  if (chart.querySelector(".round-bar-unknown"))
    chart.setAttribute(
      "aria-description",
      "Muted bars have an unknown open comment count.",
    );
  return chart;
}

/** The comments of every round. An unread one may hide more of them. */
function total({ comments, partial }: Rounds): string {
  if (typeof comments !== "number")
    return comments === "absent" ? "Unread" : `Total ${WORDS[comments]}`;
  return `${comments}${partial ? "+" : ""} total`;
}

function open({ openThreads, openThreadsRound }: Rounds): string {
  if (typeof openThreads !== "number") return "? open";
  const at = openThreadsRound ? ` at round ${openThreadsRound}` : "";
  return `${openThreads} open${at}`;
}

const counted = (comments: number) =>
  `${comments} ${comments === 1 ? "comment" : "comments"}`;

/** What a Hub without rounds, or without a review read, knows of a pull. */
function plainCell({
  commentCount: comments,
  unresolvedThreadCount: threads,
}: ViewerRowUpdate): HTMLElement {
  if (comments === undefined && threads === undefined)
    return h("span", "record-rounds none", "—");
  return h(
    "span",
    "record-rounds",
    comments !== undefined && counted(comments),
    h("small", threads ? "waiting" : "", `${threads ?? "?"} open`),
  );
}

export function hasRoundFacts(rounds: Rounds | undefined): rounds is Rounds {
  return rounds !== undefined && rounds.comments !== "absent";
}

export function roundsCell(row: ViewerRowUpdate): HTMLElement {
  const { reviewRounds: rounds } = row;
  if (!hasRoundFacts(rounds)) return plainCell(row);
  const { count, keptFromMs, openThreads } = rounds;
  return h(
    "span",
    "record-rounds",
    // Reads of earlier rounds are no longer kept, so there were more.
    `${count}${keptFromMs === undefined ? "" : "+"}`,
    h("span", "sr-only", count === 1 ? " round. " : " rounds. "),
    spark(rounds),
    h(
      "small",
      typeof openThreads === "number" && openThreads > 0 ? "waiting" : "",
      `${total(rounds)} · ${open(rounds)}`,
    ),
  );
}
