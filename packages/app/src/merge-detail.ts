// Scope: the right side of Merge: one pull request, where it stands, and what
// merging it would mean for the others. Asking for a merge is not here yet.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { h, sourceLink, svg } from "./dom.ts";
import { icon } from "./icons.ts";
import type { MergeStatus } from "./merge-evidence.ts";
import { othersReady } from "./merge-order.ts";
import { mergeState } from "./merge-view.ts";
import { reasonText, recordLinks } from "./record-presentation.ts";

const signs = {
  ready: "ready",
  pending: "clock",
  stopped: "warning",
} as const;

/** The pull request, its issue, and the commit and branch it is about. */
export function mergeIdentity(row: ViewerRowUpdate): HTMLElement {
  const { mergeTarget: target } = row;
  return h(
    "p",
    "merge-id",
    ...recordLinks(row).flatMap(({ text, url }, index) => [
      index ? " · " : "",
      sourceLink(text, url),
    ]),
    ...(target
      ? [
          " · ",
          h("code", "", target.headSha.slice(0, 7)),
          " → ",
          h("code", "", target.baseRef),
        ]
      : []),
  );
}

/** Where the forge's own page is, by name where the address tells it. */
const forgeName = (url: string): string =>
  url.startsWith("https://github.com/") ? "GitHub" : "its own page";

function readyText(row: ViewerRowUpdate, approved: boolean): HTMLElement {
  const passed = [
    row.ciStatus === "passed" && "Checks",
    approved && "review",
  ].filter(Boolean);
  const text = h(
    "p",
    "",
    passed.length
      ? `${passed.join(" and ").replace(/^r/, "R")} passed. `
      : "Nothing is in the way. ",
  );
  if (row.url)
    text.append(sourceLink(`Merge on ${forgeName(row.url)}`, row.url), ".");
  return text;
}

function stateText(
  row: ViewerRowUpdate,
  status: MergeStatus,
  approved: boolean,
): HTMLElement {
  if (status === "ready") return readyText(row, approved);
  const { tone, blockers } = mergeState(row, status);
  if (tone === "stopped")
    return h(
      "p",
      "",
      "A person must lift the hold before this can merge.",
      blockers && ` Also in the way: ${blockers}.`,
    );
  // What the Hub said was in the way is as old as its other facts.
  if (status === "checking") return h("p", "", "Waiting for fresh facts.");
  return row.reason
    ? reasonText(row.reason)
    : h("p", "", blockers ? `In the way: ${blockers}.` : "Waiting.");
}

/** Where the pull request stands, and the command that merges it where this
 * device may have one. */
export function mergeStanding(
  row: ViewerRowUpdate,
  status: MergeStatus,
  approved: boolean,
  command: HTMLElement | undefined,
): HTMLElement {
  const { label, tone } = mergeState(row, status);
  const state = h("strong", "", icon(signs[tone], 17), label);
  state.dataset.tone = tone;
  return h(
    "div",
    "merge-standing",
    state,
    stateText(row, status, approved),
    command,
  );
}

/** The evidence that lets a ready pull request merge, as far as it is known. */
export function mergeProof(
  row: ViewerRowUpdate,
  approved: boolean,
): HTMLElement | undefined {
  const facts = [
    row.ciStatus === "passed" && "Checks passed",
    approved && "Approved",
    row.unresolvedThreadCount === 0 && "No open threads",
    row.mergeableState === "clean" && "Clear",
  ].filter((fact) => fact !== false);
  if (!facts.length) return undefined;
  return h(
    "ul",
    "merge-proof",
    ...facts.map((fact, index) =>
      h("li", "", icon(index ? "check" : "checked", index ? 15 : 17), fact),
    ),
  );
}

const flows = [
  [19, "var(--accent)"],
  [58, "var(--warning)"],
  [97, "var(--blue)"],
] as const;

/** One stream from this merge to each of the three figures beside it. */
function streams(): SVGSVGElement {
  const drawing = svg("svg", {
    viewBox: "0 0 310 116",
    preserveAspectRatio: "none",
    "aria-hidden": "true",
  });
  for (const [y, colour] of flows) {
    const stream = svg("g", { stroke: colour, fill: "none" });
    for (let i = -5; i <= 5; i++)
      stream.append(
        svg("path", {
          d: `M18 58 C54 ${58 + i * 3} 56 ${y - i * 3} 96 ${y}`,
          opacity: ".34",
          "stroke-width": ".8",
        }),
      );
    stream.append(svg("circle", { cx: 96, cy: y, r: 3, fill: colour }));
    drawing.append(stream);
  }
  return drawing;
}

const figure = (count: number | string, name: string) =>
  h("li", "", h("b", "", count), ` ${name}`);

/** What merging this would mean for the rest, and what the Hub cannot say. */
export function mergeImpact(
  row: ViewerRowUpdate,
  rows: ReadonlyMap<string, ViewerRowUpdate>,
  now: number,
  sourceGaps: boolean,
): HTMLElement[] {
  const { recheck, elsewhere } = othersReady(row, rows, now);
  // A list can name a pull request that the live view does not follow. What
  // stands beside that one is then not known either.
  const known = rows.has(row.workId);
  const gap = !known
    ? "The live view does not follow this pull request"
    : sourceGaps
      ? "Source coverage is partial"
      : undefined;
  /** None found is no answer while some may be missing. */
  const counted = (found: number) => (known && (found || !gap) ? found : "?");
  const branch = row.mergeTarget?.baseRef;
  const others = recheck.map((other) => {
    const [page] = recordLinks(other);
    return h(
      "li",
      "",
      sourceLink(page?.text ?? other.workId, page?.url),
      ` ${other.title ?? ""}`,
    );
  });
  return [
    h(
      "div",
      "merge-map",
      streams(),
      h("span", "merge-mark", icon("merge", 17)),
      h(
        "ul",
        "",
        figure("?", "Pickups waiting"),
        figure(
          counted(recheck.length),
          known && recheck.length === 1 ? "PR to recheck" : "PRs to recheck",
        ),
        figure(counted(elsewhere.length), "On other targets"),
      ),
    ),
    h(
      "div",
      "merge-after",
      h("h3", "", "Waiting for this merge"),
      h(
        "p",
        "",
        "Unknown. The Hub does not report which pickups wait for a merge yet.",
      ),
      h("h3", "", "Possible overlap"),
      others.length
        ? h("ul", "", ...others)
        : h(
            "p",
            "",
            gap
              ? `Unknown. ${gap}.`
              : `No other ready pull request here merges into ${branch}.`,
          ),
      others.length
        ? h(
            "p",
            "",
            `${gap ? `${gap}, so there may be more. ` : ""}Recheck ${branch} of ${row.repoId} after the merge. The Hub does not report which files a change touches yet.`,
          )
        : undefined,
    ),
  ];
}
