import type {
  HostCapacityEntry,
  ViewerHelloReply,
  ViewerRowUpdate,
  WorkListFilter,
  WorkListSortSpec,
} from "@jig/protocol/contract";
import type { LiveState } from "./live-viewer.ts";

/** What a person typed, as the Hub's filter. A number goes as it is, because
 * the Hub knows whether it is a pull request or an issue. */
export function lookupFilter(value: string): WorkListFilter {
  const query = value.trim().slice(0, 128);
  if (!query) return {};
  for (const [prefix, field] of [
    ["issue:", "issueKeys"],
    ["epic:", "epicIds"],
    ["title:", "titleContains"],
  ] as const) {
    if (!query.toLowerCase().startsWith(prefix)) continue;
    const literal = query.slice(prefix.length).trim();
    if (!literal) continue;
    if (field === "titleContains") return { titleContains: literal };
    if (/^[A-Za-z0-9._:/-]+$/.test(literal)) return { [field]: [literal] };
  }
  if (/^EPIC-[0-9]+$/i.test(query)) return { epicIds: [query] };
  if (/^[A-Z][A-Z0-9_]*-[0-9]+$/i.test(query)) return { issueKeys: [query] };
  return { query };
}

export const recentDays = 14;
export const workflowStates = [
  "done",
  "in-progress",
  "queued",
  "blocked",
  "backlogged",
  "cancelled",
] as const satisfies readonly NonNullable<
  WorkListFilter["workflowStates"]
>[number][];
export const driveStates = [
  "driving",
  "parked",
  "stale",
  "converged",
  "ready",
  "checking",
  "stopped",
  "held",
] as const satisfies readonly NonNullable<
  WorkListFilter["driveStates"]
>[number][];
export const blockerKinds = [
  "human-decision",
  "conflict",
  "ci-failing",
  "stopped",
  "hold",
  "review-needed",
  "dependency-blocked",
] as const satisfies readonly NonNullable<
  WorkListFilter["blockerKinds"]
>[number][];
export const readinessStates = [
  "ready",
  "checking",
  "blocked",
] as const satisfies readonly NonNullable<
  WorkListFilter["mergeReadiness"]
>[number][];
export const sortFields = [
  ["priority", "Priority"],
  ["updatedAtMs", "Last updated"],
  ["closedAtMs", "Closed"],
  ["driveState", "Execution"],
  ["prNumber", "Pull request number"],
  ["workId", "Work ID"],
] as const satisfies readonly [WorkListSortSpec["field"], string][];

export const defaultSort: readonly WorkListSortSpec[] = [
  { field: "priority", direction: "asc" },
  { field: "updatedAtMs", direction: "desc" },
];

/** The orders a person picks by name. Any other is made under Filters. */
export const namedOrders = [
  ["Priority first", defaultSort],
  ["Newest update", [{ field: "updatedAtMs", direction: "desc" }]],
  ["Oldest update", [{ field: "updatedAtMs", direction: "asc" }]],
] as const satisfies readonly [string, readonly WorkListSortSpec[]][];

/** The repositories of the work this viewer can see now. */
export function visibleRepositories(
  state: Pick<LiveState, "authority" | "view">,
): string[] {
  const repositories =
    state.authority?.repositories ??
    Array.from(state.view?.rows.values() ?? [], ({ repoId }) => repoId);
  return [...new Set(repositories)].sort((a, b) => a.localeCompare(b));
}

export function withTieBreak(
  sort: readonly WorkListSortSpec[],
): WorkListSortSpec[] {
  const used = new Set<WorkListSortSpec["field"]>();
  const terms: WorkListSortSpec[] = [];
  for (const term of sort) {
    if (used.has(term.field)) continue;
    used.add(term.field);
    terms.push(term);
    if (terms.length === 4) break;
  }
  if (!used.has("workId")) {
    if (terms.length === 4) terms.pop();
    terms.push({ field: "workId", direction: "asc" });
  }
  return terms;
}

type FleetScope = ViewerHelloReply["payload"]["fleetScope"];

/** Whether the viewer's fleet scope covers this host at all. */
export function hostInScope(
  host: HostCapacityEntry,
  fleetScope: FleetScope | undefined,
): boolean {
  if (fleetScope === undefined || fleetScope === "none") return false;
  return (
    fleetScope === "all" ||
    host.hostKind === "shared" ||
    host.ownership === "mine" ||
    (fleetScope === "team-scoped" && host.ownership === "team")
  );
}

/** Whether a host filter may name this host. A filter never names a peer. */
export function hostFilterable(
  host: HostCapacityEntry,
  fleetScope: FleetScope | undefined,
): boolean {
  return host.ownership !== "peer" && hostInScope(host, fleetScope);
}

export function hasFleetAccess(state: LiveState): boolean {
  const scope = state.authority?.fleetScope;
  return scope !== undefined && scope !== "none";
}

export function visibleHosts(state: LiveState): HostCapacityEntry[] {
  return (state.view?.health.hosts ?? []).filter((host) =>
    hostFilterable(host, state.authority?.fleetScope),
  );
}

export function displayHost(
  row: ViewerRowUpdate,
  hosts: ReadonlyMap<string, string>,
): string {
  if (row.hostId === null)
    return row.state === "closed" || row.state === "merged"
      ? ""
      : "Nobody has taken this yet";
  if (row.hostId === undefined) return "";
  return hosts.get(row.hostId) ?? "";
}

/** What a list asks for, before a person's choice of repositories. */
export function askedFilter(
  filter: WorkListFilter,
  section: "work" | "merge",
  group: WorkListFilter["group"],
  workScope: NonNullable<WorkListFilter["workScope"]>,
): WorkListFilter {
  if (section === "merge")
    return { mergeReadiness: ["ready", "checking", "blocked"], ...filter };
  return group === undefined ? filter : { ...filter, group, workScope };
}

/** What stands below a list: how many there are, or which page this is. */
export function pageSummary(
  section: "work" | "merge",
  page: number,
  single: boolean,
  updating: boolean,
  estimate: number | null | undefined,
  count: number,
  personal = false,
): string {
  if (section === "merge" && !single) {
    const prefix = `Page ${page}`;
    if (updating) return `${prefix} · Updating`;
    if (personal) return `${prefix} · ${count.toLocaleString()} shown`;
    return estimate == null ? prefix : `${prefix} · About ${estimate} matches`;
  }
  if (updating) return "Updating…";
  const total = personal ? count : (estimate ?? count);
  const items = `${total.toLocaleString()} ${total === 1 ? "item" : "items"}`;
  return single ? items : `${items} · Page ${page}`;
}

export class KeysetPages {
  #starts: (string | undefined)[] = [undefined];

  get index(): number {
    return this.#starts.length;
  }

  get cursor(): string | undefined {
    return this.#starts.at(-1);
  }

  next(cursor: string): boolean {
    if (this.#starts.includes(cursor)) return false;
    this.#starts.push(cursor);
    return true;
  }

  back(): void {
    if (this.index > 1) this.#starts.pop();
  }

  reset(): void {
    this.#starts = [undefined];
  }
}
