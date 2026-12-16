/**
 * The anomalies the reflection route (`reflection-route.ts`) records: each
 * infrastructure incident of the newest line (`line-anomalies.ts`) that
 * repeats, at least `INCIDENT_AT_LEAST` needs folded on one signature, or
 * whose signature is terminal on its first occurrence. One finding per
 * repository, stage and signature per host-time week, its id derived from
 * them, so a signature that stays on the line all week is one finding and
 * one still there in a later week is a new occurrence toward its escalation.
 *
 * A finding names the signature, the count, the targets and when the first
 * and the last began; never a need's reason, which can quote a run's output.
 */
import { sessionBlock } from "../../skills/reflect/scripts/lib/context.ts";
import {
  derivedId,
  eventProblems,
  type FindingEvent,
  nowAt,
} from "../../skills/reflect/scripts/lib/events.ts";
import { Defect } from "../../shared/errors.ts";
import type { LineNeed } from "./dashboard-contract.ts";
import { INCIDENT_AT_LEAST, TERMINAL_SIGNATURES } from "./line-anomalies.ts";

/** The most targets a finding names one by one; the rest it counts. */
const TARGETS_LISTED = 10;

/** An anomaly need of the line, with its signature. */
export type AnomalyNeed = LineNeed & { category: "anomaly"; signature: string };

/** The anomalies of `slug` on the line that the route records: repeated ones, and terminal ones at once. */
export function recordableAnomalies(
  needs: readonly LineNeed[],
  slug: string,
): AnomalyNeed[] {
  const selected = needs.filter(
    (n): n is AnomalyNeed =>
      (n.repo === slug || n.repo === "host") &&
      n.category === "anomaly" &&
      typeof n.signature === "string" &&
      ((n.incident?.count ?? 1) >= INCIDENT_AT_LEAST ||
        TERMINAL_SIGNATURES.has(n.signature) ||
        n.repo === "host"),
  );
  const grouped = new Map<string, AnomalyNeed[]>();
  for (const need of selected) {
    const key = `${need.stage}\u0000${need.signature}`;
    const group = grouped.get(key);
    if (group === undefined) grouped.set(key, [need]);
    else group.push(need);
  }
  return [...grouped.values()].map((members) => {
    if (members.length === 1) return members[0] as AnomalyNeed;
    const first = [...members].sort((a, b) =>
      a.since.localeCompare(b.since),
    )[0] as AnomalyNeed;
    const incidents = members.flatMap(
      (need) =>
        need.incident?.members ?? [{ target: need.target, since: need.since }],
    );
    const ordered = [...incidents].sort((a, b) =>
      a.since.localeCompare(b.since),
    );
    return {
      ...first,
      covers: ordered
        .map((member) => member.target)
        .filter((target) => target !== first.target),
      incident: {
        signature: first.signature,
        count: ordered.length,
        members: ordered,
        firstSeen: (ordered[0] as { since: string }).since,
        lastSeen: (ordered.at(-1) as { since: string }).since,
      },
    };
  });
}

/** The finding's id: the repository, the stage, the signature and the week. */
export function anomalyFindingId(
  repository: string,
  need: Pick<AnomalyNeed, "stage" | "signature">,
  week: string,
): string {
  return derivedId([
    repository,
    "dispatch-anomaly",
    need.stage,
    need.signature,
    week,
  ]);
}

function targetsText(targets: readonly string[]): string {
  const named = targets.slice(0, TARGETS_LISTED).join(", ");
  const more = targets.length - TARGETS_LISTED;
  return more > 0 ? `${named}; and ${more} more` : named;
}

/** The finding event for one anomaly, its id derived from the repository, stage, signature and week. */
export function anomalyFindingEvent(
  need: AnomalyNeed,
  repository: string,
  nowMs: number,
  week: string,
): FindingEvent {
  const count = need.incident?.count ?? 1;
  const targets = need.incident?.members.map((m) => m.target) ?? [need.target];
  const first = need.incident?.firstSeen ?? need.since;
  const last = need.incident?.lastSeen ?? need.since;
  const terminal = TERMINAL_SIGNATURES.has(need.signature);
  const event: FindingEvent = {
    v: 1,
    type: "finding",
    id: anomalyFindingId(repository, need, week),
    at: nowAt(Temporal.Instant.fromEpochMilliseconds(nowMs)),
    session: sessionBlock(import.meta.dir),
    change: { repository, branch: null, pull_request: null, issue: null },
    kind: "error",
    severity: terminal ? "high" : "medium",
    class: `dispatch-anomaly-${need.signature}`,
    target: { scope: "tool", tool: "jig", name: "dispatch" },
    title: `The infrastructure anomaly ${need.signature} stopped ${count} ${need.stage} target${count === 1 ? "" : "s"} on ${need.repo}`,
    description: [
      `The dispatcher's line held ${count} ${need.cause} need${count === 1 ? "" : "s"} on the ${need.stage} stage of ${need.repo} with the infrastructure signature ${need.signature}, the first beginning ${first} and the last ${last}.`,
      `The targets: ${targetsText(targets)}.`,
      terminal
        ? "The signature is terminal: a re-arm does not clear it, so one occurrence is recorded."
        : `The dispatcher records a signature once at least ${INCIDENT_AT_LEAST} needs share it.`,
      `It records a signature once per week (this is ${week}); one still on the line in a later week is a new finding.`,
    ].join(" "),
    suggested_fix: `Find what makes the ${need.stage} stage stop with ${need.signature} here: the host's setup, a tool or service the stage depends on, or a dispatcher rule that hands a mechanical stop to a person. When the cause is Jig's, escalate it to a tracked issue through the reflection review; the dispatcher changes nothing itself.`,
  };
  const problems = eventProblems(event);
  if (problems.length > 0)
    throw new Defect(`the finding does not read: ${problems.join("; ")}`);
  return event;
}
