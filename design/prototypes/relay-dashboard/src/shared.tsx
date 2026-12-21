export type Host = "Cedar" | "Elm" | "Pine";
export type Scope = "All" | Host;
export type WorkItem = {
  issue: number;
  pr?: number;
  issueUrl: string;
  prUrl?: string;
  repo: string;
  host: Host;
  title: string;
  priority: "Urgent" | "High" | "Medium" | "Low" | "Unset" | "Unknown";
  state: string;
  revision: string;
  areas: string[];
  high: string[];
  plus: number;
  minus: number;
  comments: number[];
  threads: (number | null)[];
  fails: number[];
  conflicts: number[];
  duration: number[];
  reason: string;
  wait: number;
};
export type PageProps = {
  items: WorkItem[];
  scope: Scope;
  setScope: (s: Scope) => void;
  selected: number | undefined;
  order: number[];
  setOrder: (ids: number[]) => void;
};
export function ID({
  item,
  kind = "issue",
  className = "",
  short = false,
}: {
  item: WorkItem;
  kind?: "pr" | "issue";
  className?: string;
  short?: boolean;
}) {
  if (kind === "pr" && !item.pr) return null;
  const href = kind === "pr" ? item.prUrl : item.issueUrl;
  if (!href)
    return (
      <span>
        {kind === "pr" ? "PR" : "Issue"} #{kind === "pr" ? item.pr : item.issue}
      </span>
    );
  return (
    <a
      className={`record-id ${className}`}
      href={kind === "pr" ? item.prUrl : item.issueUrl}
      onClick={(e) => e.stopPropagation()}
    >
      {short ? "" : kind === "pr" ? "PR " : "Issue "}#
      {kind === "pr" ? item.pr : item.issue}
    </a>
  );
}
export function shownPriority(p: WorkItem["priority"]) {
  return p === "Unknown" || p === "Unset" ? undefined : p;
}
export function hasDiff(r: WorkItem) {
  return (
    !!r.pr &&
    r.revision !== "Unknown" &&
    Number.isFinite(r.plus) &&
    Number.isFinite(r.minus)
  );
}
