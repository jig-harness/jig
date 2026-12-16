/**
 * Which of the line's needs are infrastructure anomalies rather than a
 * person's decisions, and the incidents that fold repeated anomalies into one
 * card.
 *
 * An anomaly is a mechanical stop the dispatcher can name from its own
 * records, never from free text: a stage's launch that died, crashed, failed
 * at startup or ended within a minute without a result; a drive's re-arm that
 * ended without moving its ledger; a drive stopped on a reviewer that failed
 * or skipped its head, on a wait that never settled, or on a mechanical exit
 * past its re-drives; and the host's own faults (a tracker it cannot reach,
 * calls failing, its state storage). Each carries a signature, a kebab-case
 * name of that root cause. A need that asks a question, carries a framed
 * decision or is a park is always a person's decision, whatever its records
 * say.
 *
 * Anomalies of one repository that share a cause, a stage and a signature
 * fold into one incident card: the earliest one's need, listing every target
 * it covers, how many there are and when the first and the last began, and
 * keeping that need's own choices. One anomaly alone stays the card it was,
 * and so does each of the host's own faults, whose subjects differ.
 */
import type {
  LineIncident,
  LineNeed,
  NeedCause,
} from "./dashboard-contract.ts";
import type { ReadRecord } from "./launches.ts";
import { text } from "./line-queue.ts";
import type { Action } from "./types.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { parseMs } from "../../shared/time.ts";

/** A launch that failed this soon after its record was written, with no result, crashed on start. */
const RAPID_EXIT_MS = 60_000;

/** How many anomalies sharing a signature fold into one incident. */
export const INCIDENT_AT_LEAST = 2;

/** The closing-report causes that name the host or its tools rather than the work. */
const INFRA_REPORT_CAUSES: ReadonlySet<string> = new Set([
  "crashed",
  "startup",
  "tool-failed",
  "environment",
]);

/** The host's own faults: anomalies by their cause alone, each its own card about its own subject (an account, a system), never folded. */
const HOST_CAUSES: ReadonlySet<NeedCause> = new Set<NeedCause>([
  "tracker-unreachable",
  "calls-failing",
  "probe-floor",
  "state-storage",
  "dispatch-local-settings",
  "account-startup",
  "account-credential-command",
]);

/** The causes that are a person's decision by what they are. */
const DECISION_CAUSES: ReadonlySet<NeedCause> = new Set<NeedCause>([
  "parked",
  "pickup-question",
  "epic-plan",
]);

/** Drive exits a person's need stops on that are mechanical, by their signature. */
const MECHANICAL_EXITS: ReadonlyMap<number, string> = new Map([
  [DRIVE_EXIT.REVIEW_SKIPPED, "drive-review-skipped"],
  [DRIVE_EXIT.CI_INFRA_PERSISTED, "drive-ci-infra-persisted"],
  [DRIVE_EXIT.CHECK_RUNS_UNREADABLE, "drive-check-runs-unreadable"],
  [DRIVE_EXIT.WORKTREE_UNCLEAN, "drive-worktree-unclean"],
  [DRIVE_EXIT.DRIVE_HELD_BY_OTHER_WORKTREE, "drive-held-by-other-worktree"],
]);

/**
 * Signatures one occurrence of is already terminal: a re-arm cannot clear
 * them, so the reflection route records them without waiting for a second.
 */
export const TERMINAL_SIGNATURES: ReadonlySet<string> = new Set([
  "reviewer-failed",
  "drive-review-skipped",
]);

/** A stage's name in a signature: a takeover's launch is a drive's as a re-arm's is. */
function stageWord(action: string): string {
  return action === "takeover" ? "rearm" : action;
}

/** The launch record the need's evidence names: its pass's, else its failed re-arm's, else its last unsettled re-arm's. */
function launchOf(
  action: Action,
  records: readonly ReadRecord[],
): ReadRecord | undefined {
  const id =
    text(action.evidence, "record") ??
    text(action.evidence, "failedRearm") ??
    text(action.evidence, "notSettledRecord");
  return id === null ? undefined : records.find((r) => r.record.id === id);
}

/** What an ended launch's exit and report say went wrong with the host or its tools; `null` when nothing mechanical. */
function endedSignature(
  found: ReadRecord,
  exit: Extract<ReadRecord["state"], { kind: "ended" }>["exit"],
  stage: string,
): string | null {
  if (exit.startup !== undefined) return `${stage}-startup`;
  const cause = found.report?.report.cause;
  if (cause !== undefined && INFRA_REPORT_CAUSES.has(cause))
    return `${stage}-${cause}`;
  // A pass that exited cleanly without a result did nothing wrong mechanically.
  if (found.result !== null || exit.code === 0) return null;
  const ran = parseMs(exit.at) - parseMs(found.record.createdAt);
  return Number.isFinite(ran) && ran <= RAPID_EXIT_MS
    ? `${stage}-rapid-exit`
    : null;
}

/** What a launch's own record says went wrong with the host or its tools; `null` when it names nothing mechanical. */
function launchSignature(found: ReadRecord): string | null {
  const stage = stageWord(found.record.action);
  if (found.result === null && found.unwritten !== undefined)
    return `${stage}-result-unwritten`;
  const { state } = found;
  if (state.kind === "died") return `${stage}-died`;
  return state.kind === "ended"
    ? endedSignature(found, state.exit, stage)
    : null;
}

/** Whether the need asks a person something: a question, a framed decision, or a cause that is one. */
function asksPerson(action: Action & { cause: NeedCause }): boolean {
  return (
    DECISION_CAUSES.has(action.cause) ||
    action.framed !== undefined ||
    text(action.evidence, "question") !== null ||
    text(action.evidence, "stewardAsk") !== null
  );
}

/**
 * The anomaly signature of a need the tick planned, from its evidence and
 * the launch record it names; `null` when it is a person's decision.
 */
export function anomalySignature(
  action: Action & { cause: NeedCause },
  records: readonly ReadRecord[],
): string | null {
  if (HOST_CAUSES.has(action.cause)) return action.cause;
  if (asksPerson(action)) return null;
  const { evidence } = action;
  if (text(evidence, "reviewerFailureApp") !== null) return "reviewer-failed";
  if (typeof evidence.notSettledRearms === "number")
    return "drive-not-settled-repeated";
  const found = launchOf(action, records);
  const launched = found === undefined ? null : launchSignature(found);
  if (launched !== null) return launched;
  if (typeof evidence.rearmExit === "number") return "rearm-ended-unmoved";
  const exit = evidence.exit;
  return typeof exit === "number" ? (MECHANICAL_EXITS.get(exit) ?? null) : null;
}

/**
 * A need's category and, for an anomaly, its signature. A need carrying a
 * decision a session or a park framed is a decision whatever its signature;
 * the choice the dispatcher frames on a stop it cannot settle itself (run it
 * again, or hide the card) leaves an anomaly an anomaly.
 */
export function categoryOf(
  need: Pick<LineNeed, "cause" | "decisions">,
  signature: string | null,
): Pick<LineNeed, "category" | "signature"> {
  const asked = need.decisions.some((d) => d.answer?.framedBy !== "dispatcher");
  const anomaly =
    !asked && (signature ?? (HOST_CAUSES.has(need.cause) ? need.cause : null));
  return typeof anomaly === "string"
    ? { category: "anomaly", signature: anomaly }
    : { category: "decision" };
}

/** A need with its category set: one built without a signature reads its cause alone. */
function categorized(need: LineNeed): LineNeed {
  return need.category === undefined
    ? { ...need, ...categoryOf(need, null) }
    : need;
}

const keyOf = (n: LineNeed): string =>
  JSON.stringify([n.repo, n.cause, n.stage, n.signature]);

const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? "" : "s"}`;

/** One card for anomalies that share a root: the earliest one's need, covering every target. */
function incidentOf(members: readonly LineNeed[]): LineNeed {
  const sorted = [...members].sort((a, b) => a.since.localeCompare(b.since));
  const first = sorted[0] as LineNeed;
  const last = sorted.at(-1) as LineNeed;
  const targets = sorted.map((n) => n.target);
  const incident: LineIncident = {
    signature: first.signature as string,
    count: sorted.length,
    members: sorted.map((n) => {
      const { incident: _, covers: __, ...details } = n;
      return { target: n.target, since: n.since, details };
    }),
    firstSeen: first.since,
    lastSeen: last.since,
  };
  return {
    ...first,
    covers: targets.filter((t) => t !== first.target),
    incident,
    reason: `${plural(incident.count, `${first.cause} need`)} on ${first.repo} share the infrastructure signature ${incident.signature} (${targets.join(", ")}), from ${incident.firstSeen} to ${incident.lastSeen}; the first: ${first.reason}`,
  };
}

/**
 * The line's needs with every one categorized, and the anomalies that share
 * a repository, cause, stage and signature folded into one incident card at
 * the place of the first of them; decisions and lone anomalies stay as they
 * were, in their order.
 */
export function withIncidents(needs: readonly LineNeed[]): LineNeed[] {
  const all = needs.map(categorized);
  const groups = new Map<string, LineNeed[]>();
  for (const need of all) {
    if (
      need.category !== "anomaly" ||
      HOST_CAUSES.has(need.cause) ||
      (need.covers ?? []).length > 0
    )
      continue;
    const key = keyOf(need);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [need]);
    else group.push(need);
  }
  const folded = new Set<string>();
  return all.flatMap((need) => {
    const key = need.category === "anomaly" ? keyOf(need) : null;
    const members = key === null ? undefined : groups.get(key);
    if (key === null || members === undefined || !members.includes(need))
      return [need];
    if (members.length < INCIDENT_AT_LEAST) return [need];
    if (folded.has(key)) return [];
    folded.add(key);
    return [incidentOf(members)];
  });
}
