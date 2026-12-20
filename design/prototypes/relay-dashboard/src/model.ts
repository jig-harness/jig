import { ready } from "./mergeData";
import data from "./work.json";
import { shownPriority, type Scope, type WorkItem } from "./shared";
export const priorities = ["Urgent", "High", "Medium", "Low"];
function rank(row: WorkItem) {
  const value = shownPriority(row.priority);
  return value ? priorities.indexOf(value) : priorities.length;
}
export const items: WorkItem[] = [
  ...(data as WorkItem[]),
  ...ready,
  {
    issue: 65,
    issueUrl: "#issue/65",
    host: "Cedar",
    title: "Import contacts",
    state: "Decision",
    repo: "core",
    priority: "Unset",
    revision: "Pending",
    areas: [],
    high: [],
    plus: 0,
    minus: 0,
    threads: [],
    comments: [],
    fails: [],
    conflicts: [],
    wait: 50,
    duration: [0, 50, 0, 0],
    reason: "The pickup is waiting for a decision on archived rows.",
  },
];
export function visible(
  rows: WorkItem[],
  scope: Scope,
  search = "",
  repo = "",
  sort = "priority",
) {
  return rows
    .filter(
      (r) =>
        (scope === "All" || r.host === scope) &&
        (!repo || r.repo === repo) &&
        [
          r.title,
          r.state,
          shownPriority(r.priority),
          r.repo,
          `#${r.issue}`,
          r.pr ? `#${r.pr}` : "",
          ...r.areas,
        ]
          .join(" ")
          .toLowerCase()
          .includes(search.trim().toLowerCase()),
    )
    .sort((a, b) =>
      sort === "rounds"
        ? b.comments.length - a.comments.length
        : sort === "stall"
          ? b.duration[1] - a.duration[1]
          : rank(a) - rank(b),
    );
}
export function time(m: number) {
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}
export function route(hash: string) {
  const [page, id] = hash.split("?")[0].replace(/^#/, "").split("/");
  return {
    page: [
      "work",
      "merge",
      "inbox",
      "queue",
      "health",
      "account",
      "issue",
      "pr",
    ].includes(page)
      ? page
      : "work",
    selected: id && /^\d+$/.test(id) ? Number(id) : undefined,
  };
}
