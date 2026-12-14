/**
 * Deterministic state-machine invariant validator for Factory Atoms scenarios.
 * Covers ADR-0003, ADR-0010, ADR-0013, ADR-0016, ADR-0024, ADR-0025, ADR-0029.
 */
import type {
  AdrCode,
  AtomNode,
  BoardColumn,
  HubEdge,
  InvariantViolation,
  IssueLink,
  PrDetail,
  ScenarioSpec,
  ScenarioStep,
  WaapiTrack,
} from "./model.ts";

type Reporter = (adr: AdrCode, rule: string, message: string) => void;

const ADMITTED: ReadonlySet<BoardColumn> = new Set([
  "picking-up",
  "driven",
  "needs-you",
  "ready-to-merge",
  "merged",
]);

function checkMergeAtom(atom: AtomNode, add: Reporter): void {
  if (atom.kind === "merge-gate") {
    if (atom.owner !== "human" || atom.glyph !== "sym-human-hex") {
      add(
        "ADR-0003",
        "merge-gate-emblem",
        `${atom.id} must use human owner and sym-human-hex.`,
      );
    }
    return;
  }
  if (atom.glyph === "sym-human-hex") {
    add(
      "ADR-0003",
      "human-hex-exclusive",
      `${atom.id} (${atom.kind}) cannot reuse sym-human-hex.`,
    );
  }
}

function checkPrBoundsAndPark(
  pr: PrDetail,
  hasNeedsYou: boolean,
  add: Reporter,
): void {
  if ((pr.stage === "ready" || pr.stage === "merged") && !pr.humanMergeRequired)
    add(
      "ADR-0003",
      "pr-requires-human-merge",
      `${pr.id} must require human merge.`,
    );
  if (pr.maxRounds <= 0 || pr.driveRound < 0 || pr.driveRound > pr.maxRounds)
    add(
      "ADR-0010",
      "bounded-drive-rounds",
      `${pr.id} exceeds round cap ${pr.maxRounds}.`,
    );
  if (pr.stage !== "needs-human") return;
  if (!pr.parkedReason?.trim())
    add("ADR-0010", "framed-park-reason", `${pr.id} needs parkedReason.`);
  if (!hasNeedsYou)
    add("ADR-0010", "needs-you-column", `${pr.id} must appear in needs-you.`);
}

function checkPrReadiness(pr: PrDetail, add: Reporter): void {
  if (pr.stage === "converged" && pr.labels.includes("jig:ready")) {
    add(
      "ADR-0029",
      "converged-distinct-from-ready",
      `${pr.id} cannot claim jig:ready while converged.`,
    );
  }
  if (pr.stage !== "ready") return;
  const checksPass =
    pr.checks.length > 0 &&
    pr.ciStatus === "pass" &&
    pr.checks.every((c) => c.status === "pass");
  const threadsSettled = pr.threads.every((t) => t.outcome !== "open");
  const conflictFactsSettled = !pr.hasConflict && pr.conflictResolved;
  if (
    !pr.labels.includes("jig:ready") ||
    !checksPass ||
    !conflictFactsSettled ||
    !threadsSettled
  ) {
    add(
      "ADR-0029",
      "fact-verified-ready",
      `${pr.id} lacks verified readiness facts.`,
    );
  }
}

function checkDeferredThreads(
  pr: PrDetail,
  links: readonly IssueLink[],
  byId: ReadonlyMap<string, AtomNode>,
  add: Reporter,
): void {
  for (const thread of pr.threads) {
    if (thread.outcome !== "deferred") continue;
    const fid = thread.filedIssueId?.trim();
    if (!fid) {
      add(
        "ADR-0025",
        "deferred-outside-epic",
        `Deferred ${thread.id} must name its filed follow-up issue.`,
      );
      continue;
    }
    const inEpic = links.some(
      (l) =>
        l.relation === "parent" &&
        l.to === fid &&
        byId.get(l.from)?.kind === "epic",
    );
    const related = links.some(
      (l) => l.relation === "related" && (l.to === fid || l.from === fid),
    );
    if (inEpic || !related) {
      add(
        "ADR-0025",
        "deferred-outside-epic",
        `Deferred ${fid} must link related outside any epic.`,
      );
    }
  }
}

function checkLink(
  link: IssueLink,
  byId: ReadonlyMap<string, AtomNode>,
  add: Reporter,
): void {
  if (link.createdBy === "followup" && byId.get(link.to)?.kind === "pr") {
    add(
      "ADR-0013",
      "followup-indirect-reentry",
      `followup cannot link directly to PR ${link.to}.`,
    );
  }
  if (link.relation !== "blocks") return;
  const blocker = byId.get(link.from);
  const blocked = byId.get(link.to);
  if (!blocker || !blocked?.column) {
    add(
      "ADR-0024",
      "unresolved-blocks-endpoint",
      `Blocks edge ${link.from}->${link.to} needs both endpoints and admission state.`,
    );
    return;
  }
  const done = blocker.column === "merged" || blocker.status === "closed";
  if (!done && ADMITTED.has(blocked.column)) {
    add(
      "ADR-0024",
      "blocker-prevents-admission",
      `${blocked.id} admitted while ${blocker.id} is open.`,
    );
  }
}

function checkHubEdge(edge: HubEdge, add: Reporter): void {
  if (edge.authoritativeCommand) {
    add(
      "ADR-0016",
      "hub-never-commands-hosts",
      `Hub edge ${edge.from}->${edge.to} cannot command hosts.`,
    );
  }
  if (edge.direction === "hub-to-host" && edge.plannedOnly !== true) {
    add(
      "ADR-0016",
      "active-hub-edges-inward",
      `Active hub edge ${edge.from}->${edge.to} must flow inward.`,
    );
  }
}

function isSeamlessTrack(track: WaapiTrack): boolean {
  const first = track.keyframes[0];
  const last = track.keyframes[track.keyframes.length - 1];
  if (!first || !last) return false;
  return (
    first.offset === 0 &&
    last.offset === 1 &&
    first.opacity === last.opacity &&
    first.transform === last.transform
  );
}

function checkStep(
  scenario: ScenarioSpec,
  step: ScenarioStep,
  out: InvariantViolation[],
): void {
  const add: Reporter = (adr, rule, message) =>
    out.push({ adr, rule, scenarioId: scenario.id, step: step.step, message });
  const byId = new Map(step.atoms.map((a) => [a.id, a]));
  const hasNeedsYou = step.atoms.some((a) => a.column === "needs-you");

  if (step.mergeByNonHuman === true)
    add("ADR-0003", "human-merge-only", "Non-human merge is forbidden.");
  if (step.followupOpenedPr === true)
    add(
      "ADR-0013",
      "followup-never-opens-pr",
      "followup never opens PRs directly.",
    );

  for (const atom of step.atoms) checkMergeAtom(atom, add);
  for (const pr of step.prs) {
    checkPrBoundsAndPark(pr, hasNeedsYou, add);
    checkPrReadiness(pr, add);
    checkDeferredThreads(pr, step.links, byId, add);
  }
  for (const link of step.links) checkLink(link, byId, add);
  for (const edge of step.hubEdges) checkHubEdge(edge, add);
}

export function validateScenario(
  scenario: ScenarioSpec,
): readonly InvariantViolation[] {
  const out: InvariantViolation[] = [];
  if (
    scenario.steps.length === 0 ||
    scenario.restStepIndex < 0 ||
    scenario.restStepIndex >= scenario.steps.length
  ) {
    out.push({
      adr: "ADR-0010",
      rule: "valid-rest-frame",
      scenarioId: scenario.id,
      step: 0,
      message: "Invalid restStepIndex.",
    });
  }
  let prevT = -1;
  for (const step of scenario.steps) {
    if (step.tMs < prevT) {
      out.push({
        adr: "ADR-0010",
        rule: "monotonic-timeline",
        scenarioId: scenario.id,
        step: step.step,
        message: "Non-monotonic tMs.",
      });
    }
    prevT = step.tMs;
    checkStep(scenario, step, out);
  }
  for (const track of scenario.waapiTracks) {
    if (!isSeamlessTrack(track)) {
      out.push({
        adr: "ADR-0010",
        rule: "seamless-waapi-track",
        scenarioId: scenario.id,
        step: 0,
        message: `Track ${track.id} is not seamless.`,
      });
    }
  }
  return out;
}

export function validateScenarios(
  scenarios: readonly ScenarioSpec[],
): readonly InvariantViolation[] {
  return scenarios.flatMap(validateScenario);
}
