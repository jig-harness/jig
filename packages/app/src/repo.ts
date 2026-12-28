// Scope: how a repository is shown wherever its name stands: with the icon
// the Hub read from the repository when one is known, or else a quiet mark
// with the first letter of its name.
import { isRepoIconDataUrl } from "@jig/protocol/repo-icon";
import { h, svg } from "./dom.ts";
import { capital } from "./icons.ts";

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

/** Until a repository's icon is known: an outline in the icon's own box, with
 * the first letter of the name in it. */
function nameMark(repoId: string): SVGSVGElement {
  const name = repoId.slice(repoId.indexOf("/") + 1).toUpperCase();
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
    svg("path", {
      d: capital(/[A-Z]/.exec(name)?.[0] ?? ""),
      transform: "translate(8.8 7.2) scale(0.8)",
      fill: "none",
      stroke: "currentColor",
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
    img.addEventListener("error", () => img.replaceWith(nameMark(repoId)), {
      once: true,
    });
    return img;
  }
  return nameMark(repoId);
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
