// Scope: how a repository is shown wherever its name stands: with the icon
// the Hub read from the repository when available, or a deterministic sign
// from its full name as a fallback.
import { isRepoIconDataUrl } from "@jig/protocol/repo-icon";
import { h, svg } from "./dom.ts";

export type RepoIcons = ReadonlyMap<string, string>;

const shapes = [
  "M12 2.5 21 8v8l-9 5.5L3 16V8z M12 7l-5 3v4l5 3 5-3v-4z",
  "M12 2Q13 11 22 12Q13 13 12 22Q11 13 2 12Q11 11 12 2",
  "M4 5h16v15H4z M7 10v7h10v-7z",
  "M4 7l2-2 7 7-7 7-2-2 5-5z M12 16h8v3h-8z",
  "M4 13h4v7H4zm6-5h4v12h-4zm6-4h4v16h-4z",
  "M12 2 22 12 12 22 2 12z M12 8l-4 4 4 4 4-4z",
  "M14 2 4 14h6v8l10-13h-6z",
] as const;
const colours = [
  "#64ebce",
  "#d1acff",
  "#ffb673",
  "#b2ddff",
  "#ffadbf",
  "#ffe28b",
  "#a9e67c",
] as const;

/** The same number for the same name, on every page and every visit. */
function numberOf(name: string): number {
  let hash = 2_166_136_261;
  for (const char of name.toLowerCase())
    hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 16_777_619) >>> 0;
  return hash;
}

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

function generatedBadge(repoId: string): SVGSVGElement {
  const number = numberOf(repoId);
  const node = svg("svg", {
    class: "repo-icon",
    viewBox: "0 0 24 24",
    width: 16,
    height: 16,
    "aria-hidden": "true",
  });
  node.append(
    svg("rect", {
      width: 24,
      height: 24,
      rx: 6,
      fill: colours[number % colours.length] ?? colours[0],
    }),
    svg("path", {
      fill: "#101c2a",
      "fill-rule": "evenodd",
      d: shapes[(number >>> 8) % shapes.length] ?? shapes[0],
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
    img.addEventListener(
      "error",
      () => img.replaceWith(generatedBadge(repoId)),
      { once: true },
    );
    return img;
  }
  return generatedBadge(repoId);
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
