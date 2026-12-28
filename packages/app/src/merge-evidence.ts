import type {
  ViewerApproval,
  ViewerMergeTarget,
  ViewerRowUpdate,
} from "@jig/protocol/contract";

export type MergeStatus = "ready" | "checking" | "blocked" | undefined;

function matchesPull(target: ViewerMergeTarget, row: ViewerRowUpdate): boolean {
  return (
    target.repoId === row.repoId &&
    target.prNumber === row.prNumber &&
    target.evidenceRevision === row.evidenceRevision
  );
}

export function mergeDeadline(row: ViewerRowUpdate): number | undefined {
  return row.readinessExpiresAtMs == null
    ? undefined
    : Math.min(row.readinessExpiresAtMs, row.updatedAtMs + 600_000);
}

function confirmsReady(
  row: ViewerRowUpdate,
  now: number,
  deadline: number | undefined,
): boolean {
  return (
    row.checking === false &&
    row.mergeReadiness === "ready" &&
    row.mergeTarget !== undefined &&
    matchesPull(row.mergeTarget, row) &&
    row.updatedAtMs <= now &&
    deadline !== undefined
  );
}

export const unansweredMerge = (row: ViewerRowUpdate) =>
  row.reason?.startsWith("The forge gave no answer.") ? row.reason : undefined;

function hasMergeBlocker(row: ViewerRowUpdate) {
  return (
    row.mergeReadiness === "blocked" ||
    row.mergeableState === "dirty" ||
    row.blockerKinds?.includes("conflict") ||
    row.isDraft
  );
}

export function mergeStatus(row: ViewerRowUpdate, now: number): MergeStatus {
  if (row.state === "merged" || row.state === "closed") return undefined;
  if (unansweredMerge(row)) return "blocked";
  const deadline = mergeDeadline(row);
  if (deadline !== undefined && deadline <= now) return "checking";
  if (row.prNumber !== undefined && row.blockerKinds?.includes("hold"))
    return "blocked";
  if (
    row.checking ||
    row.state === "checking" ||
    row.mergeReadiness === "checking"
  )
    return "checking";
  if (hasMergeBlocker(row)) return "blocked";
  if (row.mergeReadiness === "ready" || row.state === "ready-to-merge")
    return confirmsReady(row, now, deadline) ? "ready" : "checking";
  return row.prNumber === undefined ? undefined : "checking";
}

export function desktopCommand(
  row: ViewerRowUpdate,
  now: number,
  authority: { live: boolean; phone: boolean; canOperate: boolean },
): string | undefined {
  return authority.live &&
    !authority.phone &&
    authority.canOperate &&
    mergeStatus(row, now) === "ready"
    ? (row.mergeCommand ?? undefined)
    : undefined;
}

export function currentApproval(
  row: ViewerRowUpdate,
): ViewerApproval | undefined {
  const approval = row.approval;
  if (!approval || !matchesPull(approval.target, row)) return undefined;
  const merge = row.mergeTarget;
  if (
    merge &&
    (approval.target.pullId !== merge.pullId ||
      approval.target.forgeId !== merge.forgeId ||
      approval.target.headSha !== merge.headSha ||
      approval.target.baseSha !== merge.baseSha ||
      approval.target.baseRef !== merge.baseRef)
  )
    return undefined;
  return approval;
}

export class ServerClock {
  readonly #elapsed: () => number;
  #sample: { server: number; local: number } | undefined;

  constructor(elapsed = () => performance.now()) {
    this.#elapsed = elapsed;
  }

  mark(): number {
    return this.#elapsed();
  }

  observe(serverTime: number, sent?: number): void {
    const local = this.mark();
    const transport = sent === undefined ? 0 : Math.max(0, local - sent);
    this.#sample = {
      server: Math.max(this.now(), serverTime + transport),
      local,
    };
  }

  now(): number {
    if (!this.#sample) return 0;
    return this.#sample.server + Math.max(0, this.mark() - this.#sample.local);
  }

  clear(): void {
    this.#sample = undefined;
  }
}
