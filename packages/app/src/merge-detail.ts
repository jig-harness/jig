// Scope: the right side of Merge: one pull request, where it stands, and what
// merging it would mean for the others. Asking for a merge is not here yet.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { h, sourceLink, svg } from "./dom.ts";
import { icon } from "./icons.ts";
import { isTheirs, mergesItself } from "./inbox-pulls.ts";
import type { LiveState } from "./live-viewer.ts";
import { mergeStatus } from "./merge-evidence.ts";
import { othersReady } from "./merge-order.ts";
import { ciOf, recordLinks } from "./record-presentation.ts";
import { clock } from "./work-time.ts";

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

/** Whose work it is, where the Hub had no part in it, and how long it has been
 * ready to merge. */
export function mergeStanding(
  row: ViewerRowUpdate,
  ready: boolean,
  now: number,
): HTMLElement | undefined {
  const { openedOutside, readySinceMs } = row;
  const wait = ready && readySinceMs !== undefined;
  if (!openedOutside && !wait) return undefined;
  return h(
    "p",
    "merge-origin",
    openedOutside && "This work was done outside Jig.",
    openedOutside && wait && " ",
    wait && h("span", "", "Ready to merge for ", clock(readySinceMs, now), "."),
  );
}

/** Why a pull request that is open here does not wait for the person, or
 * nothing where it does. */
export function whyNotYours(
  row: ViewerRowUpdate,
  state: Pick<LiveState, "authority" | "now">,
): string | undefined {
  const status = mergeStatus(row, state.now);
  if (row.state === "merged") return "This pull request is merged.";
  if (row.state === "closed" || row.closedAtMs != null)
    return "This pull request is closed.";
  if (isTheirs(row, state)) return undefined;
  if (status !== "ready")
    return "This pull request is not ready to merge. Work lists it until it is.";
  if (mergesItself(row, state.now))
    return "Auto-merge is on, so this pull request waits for nobody.";
  return "This pull request is ready for somebody who may merge.";
}

/** The evidence that lets a ready pull request merge, as far as it is known. */
export function mergeProof(
  row: ViewerRowUpdate,
  approved: boolean,
): HTMLElement | undefined {
  const facts = [
    row.ciStatus === "passed" && `${ciOf(row.reason)} passed`,
    approved && "Approved",
    row.unresolvedThreadCount === 0 && "No open threads",
    row.mergeableState === "clean" && !row.checking && "Clear",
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
        "Unknown. Jig does not report which pickups wait for a merge yet.",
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
            `${gap ? `${gap}, so there may be more. ` : ""}Recheck ${branch} of ${row.repoId} after the merge. Jig does not report which files a change touches yet.`,
          )
        : undefined,
    ),
  ];
}
