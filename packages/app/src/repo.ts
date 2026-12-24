// Scope: how a repository is shown wherever its name stands: with the icon
// the Hub read from the repository when one is known, or else one neutral
// mark that no repository's icon is mistaken for.
import { isRepoIconDataUrl } from "@jig/protocol/repo-icon";
import { h, svg } from "./dom.ts";

export type RepoIcons = ReadonlyMap<string, string>;

/** The icons of one view that were checked. A list draws the same one often. */
const checked = new WeakMap<RepoIcons, Map<string, boolean>>();

function iconUriFor(repoId: string, icons?: RepoIcons): string | undefined {
  const candidate = icons?.get(repoId) ?? icons?.get(repoId.toLowerCase());
  if (!icons || candidate === undefined) return undefined;
  const known = checked.get(icons) ?? new Map<string, boolean>();
  checked.set(icons, known);
  const safe = known.get(candidate) ?? isRepoIconDataUrl(candidate);
  known.set(candidate, safe);
  return safe ? candidate : undefined;
}

/** Until a repository's icon is known: the same quiet outline for every
 * repository, in the icon's own box, so it is never taken for one's icon. */
function neutralMark(): SVGSVGElement {
  const node = svg("svg", {
    class: "repo-icon",
    viewBox: "0 0 24 24",
    width: 16,
    height: 16,
    "aria-hidden": "true",
  });
  node.append(
    svg("rect", {
      x: 3,
      y: 3,
      width: 18,
      height: 18,
      rx: 5,
      fill: "none",
      stroke: "currentColor",
      "stroke-opacity": 0.4,
      "stroke-width": 2,
    }),
  );
  return node;
}

/** Always beside the name, so it has none of its own. */
export function repoIcon(
  repoId: string,
  icons?: RepoIcons,
): HTMLElement | SVGSVGElement {
  const uri = iconUriFor(repoId, icons);
  if (uri !== undefined) {
    const img = h("img", "repo-icon");
    img.src = uri;
    img.alt = "";
    img.width = 16;
    img.height = 16;
    img.decoding = "async";
    img.setAttribute("aria-hidden", "true");
    img.addEventListener("error", () => img.replaceWith(neutralMark()), {
      once: true,
    });
    return img;
  }
  return neutralMark();
}

/** `brief` is for a list, where the owner would only repeat on every line. The
 * owner stays there for a screen reader and on hover. */
export function repoName(
  repoId: string,
  brief = false,
  icons?: RepoIcons,
): HTMLElement {
  const slash = brief ? repoId.indexOf("/") + 1 : 0;
  const node = h(
    "span",
    "repo-name",
    repoIcon(repoId, icons),
    h(
      "span",
      "",
      slash > 0 && h("span", "sr-only", repoId.slice(0, slash)),
      repoId.slice(slash),
    ),
  );
  if (slash) node.title = repoId;
  return node;
}
