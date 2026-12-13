/**
 * Pure helpers for a repository's square visual mark, validated against the
 * portable base64 SVG/PNG `data:` URI contract (`plugin/shared/repo-icon-url.ts`).
 */
import type { LineSnapshot } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { isRepoIconDataUrl } from "../../plugin/shared/repo-icon-url.ts";

/** Look up a repository's validated icon `data:` URI from the current line.
 *
 * `host`, where the caller knows it (a hub host row), narrows the lookup to
 * the entries that host reported, so two hosts reporting the same slug keep
 * their own icons. Entries carry no host on a local line, where slugs are
 * unique, so the parameter changes nothing there. Lookup keys are
 * type-checked: a line that reaches the dashboard with a non-string slug
 * or icon value cannot throw here, whatever boundary let it through.
 */
export function repoIconOf(
  line: LineSnapshot | null,
  repo: string | null | undefined,
  host?: string,
): string | null {
  if (line === null || typeof repo !== "string" || repo === "") return null;
  const target = repo.toLowerCase();
  for (const entry of line.repos) {
    if (host !== undefined && entry.host !== host) continue;
    const slug =
      typeof entry.slug === "string" ? entry.slug.toLowerCase() : null;
    const lastSlug =
      typeof entry.lastSlug === "string" ? entry.lastSlug.toLowerCase() : null;
    if (
      (slug === target || lastSlug === target) &&
      isRepoIconDataUrl(entry.icon)
    ) {
      return entry.icon;
    }
  }
  return null;
}

/**
 * Decorative repository icon image. Hidden from assistive technology because
 * the repository slug always stands beside it.
 */
export function RepoIconImage({
  icon,
  size = 16,
}: {
  icon: string | null | undefined;
  size?: number;
}) {
  if (!isRepoIconDataUrl(icon)) return null;
  return (
    <img
      className="repoIcon"
      src={icon}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
    />
  );
}
