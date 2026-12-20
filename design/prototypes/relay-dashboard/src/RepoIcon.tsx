import { BookMarked } from "lucide-react";

// Fixture equivalents of the validated icon data delivered with a repository.
// These paths and colors are local artwork. No user or network input enters SVG.
function mark(color: string, path: string) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="${color}"/><path fill="#101c2a" fill-rule="evenodd" d="${path}"/></svg>`;
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}
const marks = new Map([
  [
    "fieldworks/core",
    mark("#64ebce", "M12 2.5 21 8v8l-9 5.5L3 16V8z M12 7l-5 3v4l5 3 5-3v-4z"),
  ],
  [
    "fieldworks/studio",
    mark("#d1acff", "M12 2Q13 11 22 12Q13 13 12 22Q11 13 2 12Q11 11 12 2"),
  ],
  ["fieldworks/calendar", mark("#ffb673", "M4 5h16v15H4z M7 10v7h10v-7z")],
  [
    "fieldworks/cli",
    mark("#b2ddff", "M4 7l2-2 7 7-7 7-2-2 5-5z M12 16h8v3h-8z"),
  ],
  [
    "northlake/analytics",
    mark("#92ceff", "M4 13h4v7H4zm6-5h4v12h-4zm6-4h4v16h-4z"),
  ],
  [
    "northlake/design-tokens",
    mark("#ffadbf", "M12 2 22 12 12 22 2 12z M12 8l-4 4 4 4 4-4z"),
  ],
  ["tide-labs/automation", mark("#ffe28b", "M14 2 4 14h6v8l10-13h-6z")],
]);
export default function RepoIcon({
  repo,
  owner = "fieldworks",
  fallback = false,
}: {
  repo?: string;
  owner?: string;
  fallback?: boolean;
}) {
  const icon = repo && marks.get(`${owner}/${repo}`.toLowerCase());
  if (!icon)
    return fallback ? <BookMarked aria-hidden="true" size={16} /> : null;
  return (
    <img
      className="repoIcon"
      width={16}
      height={16}
      alt=""
      aria-hidden="true"
      src={icon}
    />
  );
}
