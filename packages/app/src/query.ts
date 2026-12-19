import type {
  HostCapacityEntry,
  ViewerHelloReply,
  ViewerRowUpdate,
  WorkListFilter,
  WorkListSortSpec,
} from "@jig/protocol/contract";
import type { LiveState } from "./live-viewer.ts";

const repoPattern = "[a-zA-Z0-9._-]+/[a-zA-Z0-9._-]+";
const pull = new RegExp(`^(?:(${repoPattern})#|#?)([0-9]{1,8})$`);

export function lookupFilter(value: string): WorkListFilter {
  const query = value.trim().slice(0, 128);
  if (!query) return {};
  const reference = pullFilter(query);
  if (reference) return reference;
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

export function visibleHosts(state: LiveState): HostCapacityEntry[] {
  return (state.view?.health.hosts ?? []).filter((host) =>
    hostFilterable(host, state.authority?.fleetScope),
  );
}

export function displayHost(
  row: ViewerRowUpdate,
  hosts: ReadonlyMap<string, string>,
): string {
  if (row.hostId === null) return "Unclaimed";
  if (row.hostId === undefined) return "Host unavailable";
  return hosts.get(row.hostId) ?? "Host unavailable";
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

function pullFilter(query: string): WorkListFilter | undefined {
  const reference = pull.exec(query);
  if (reference) {
    const prNumber = Number(reference[2]);
    if (prNumber > 0) {
      return {
        pullRefs: [
          {
            prNumber,
            ...(reference[1] ? { repoId: reference[1].toLowerCase() } : {}),
          },
        ],
      };
    }
  }
  return undefined;
}
