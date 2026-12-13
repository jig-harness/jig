/**
 * Pure helpers for a repository's square visual mark, validated against the
 * portable base64 SVG/PNG `data:` URI contract (`plugin/shared/repo-icon-url.ts`).
 */
import type { LineSnapshot } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { isRepoIconDataUrl } from "../../plugin/shared/repo-icon-url.ts";

/** Look up a repository's validated icon `data:` URI from the current line. */
export function repoIconOf(
  line: LineSnapshot | null,
  repo: string | null | undefined,
): string | null {
  if (line === null || !repo) return null;
  const target = repo.toLowerCase();
  for (const entry of line.repos) {
    const slug = entry.slug?.toLowerCase();
    const lastSlug = entry.lastSlug?.toLowerCase();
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
